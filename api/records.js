const { randomBytes, scryptSync, timingSafeEqual, createHmac } = require('crypto');
const { put, get, head } = require('@vercel/blob');

const STORE = 'sudoku/game-data-v4.json';
const PUZZLE_VERSION = 5; // keep equal to PUZ_VER in index.html; raising it wipes every player's times (accounts stay)
const ACCESS_PIN = process.env.SUDOKU_ACCESS_PIN;
const SESSION_SECRET = process.env.SESSION_SECRET;
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const cleanName = v => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().replace(/\s+/g, ' ').slice(0, 16);
const todaySG = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function verify(token) {
  if (!token || !SESSION_SECRET) return null;
  const [body, sig] = String(token).split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', SESSION_SECRET).update(body).digest();
  let actual; try { actual = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
function pinHash(pin, salt) { return scryptSync(pin, salt, 32).toString('hex'); }
function sameHash(a, b) {
  try { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && timingSafeEqual(x, y); } catch { return false; }
}
// ETags: read the current one from head() (the same source put() checks against) and strip any weak "W/" prefix,
// because the ETag that get() reports can differ in format and then every conditional write is refused.
const norm = e => String(e || '').replace(/^W\//, '');
async function currentEtag() {
  try { const h = await head(STORE, { token: BLOB_TOKEN }); return norm(h && h.etag); } catch { return ''; }
}
async function readStore() {
  const before = await currentEtag();
  const result = await get(STORE, { access: 'private', token: BLOB_TOKEN, useCache: false });
  if (!result || result.statusCode !== 200) return { version: PUZZLE_VERSION, players: [] };
  let data;
  try { data = JSON.parse(await new Response(result.stream).text()) || {}; }
  catch { data = { version: PUZZLE_VERSION, players: [] }; }
  if (!Array.isArray(data.players)) data.players = [];
  const after = await currentEtag();
  if (before && after && before !== after) throw Object.assign(new Error('Records changed while reading'), { name: 'BlobPreconditionFailedError' });
  const etag = after || before || norm(result.blob && result.blob.etag);
  Object.defineProperty(data, '_etag', { value: etag || undefined, writable: true, enumerable: false });
  if (data.version !== PUZZLE_VERSION) {
    data.version = PUZZLE_VERSION;
    data.players = (data.players || []).map(p => ({ ...p, best: {}, daily: {} }));
    await writeStore(data);
  }
  return data;
}
async function writeStore(data, force = false) {
  const options = { access: 'private', token: BLOB_TOKEN, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60 };
  if (data._etag && !force) options.ifMatch = data._etag;
  else if (!data._etag) options.allowOverwrite = false; // very first write: never overwrite a file another request just created
  const saved = await put(STORE, JSON.stringify(data), options);
  const next = await currentEtag();
  Object.defineProperty(data, '_etag', { value: next || norm(saved && saved.etag) || undefined, writable: true, enumerable: false });
}
async function updateStore(mutator) {
  let lastError, lastEtag = null, same = 0, force = false;
  for (let attempt = 0; attempt < 8; attempt++) {
    let etag;
    try {
      const data = await readStore();
      etag = data._etag;
      const result = await mutator(data);
      await writeStore(data, force);
      return result;
    } catch (e) {
      if (e && e.statusCode) throw e;          // deliberate answers (for example "name already registered")
      lastError = e;
      if (e && e.name === 'BlobPreconditionFailedError') {
        same = etag && etag === lastEtag ? same + 1 : 0; lastEtag = etag;
        if (same >= 2) force = true;           // the same ETag keeps being refused although nobody else is writing: stop relying on it
      }
      await new Promise(res => setTimeout(res, 120 * (attempt + 1) + Math.random() * 200));
    }
  }
  throw lastError || new Error('The shared records are busy. Please try again.');
}
function leaderboard(data) {
  const out = {};
  for (const p of data.players) for (const [n, time] of Object.entries(p.best || {})) {
    if (!/^\d+$/.test(n) || !Number.isInteger(time)) continue;
    if (!out[n] || time < out[n].time) out[n] = { name: p.name, time };
  }
  const daily = {};
  for (const p of data.players) for (const [day, time] of Object.entries(p.daily || {})) {
    if (!daily[day] || time < daily[day].time) daily[day] = { name: p.name, time };
  }
  return { records: out, daily };
}
function send(res, status, body) { return res.status(status).json(body); }

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Authorization');
  if (!ACCESS_PIN || !SESSION_SECRET || !BLOB_TOKEN) return send(res, 500, { error: 'Server setup incomplete. Configure SUDOKU_ACCESS_PIN, SESSION_SECRET and BLOB_READ_WRITE_TOKEN in Vercel.' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const session = verify(token);
  try {
    if (req.method === 'POST') {
      let b;
      try { b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); }
      catch { return send(res, 400, { error: 'Bad request.' }); }
      if (b.action === 'unlock') {
        if (String(b.pin || '') !== ACCESS_PIN) return send(res, 401, { error: 'Incorrect game access PIN.' });
        return send(res, 200, { token: sign({ role: 'access', exp: Date.now() + 3650 * 86400000 }) });
      }
      if (!session || !['access', 'player'].includes(session.role)) return send(res, 401, { error: 'Please unlock the game first.' });
      if (b.action === 'register' || b.action === 'login') {
        if (session.role !== 'access') return send(res, 403, { error: 'Invalid session.' });
        const name = cleanName(b.name), pin = String(b.pin || '');
        if (name.length < 1 || !/^\d{4}$/.test(pin)) return send(res, 400, { error: 'Enter a name and a 4-digit player PIN.' });
        let player;
        if (b.action === 'register') {
          try {
            player = await updateStore(async data => {
              if (data.players.some(p => p.name.toLowerCase() === name.toLowerCase())) throw Object.assign(new Error('That player name is already registered. Log in instead.'), { statusCode: 409 });
              const salt = randomBytes(16).toString('hex');
              const created = { id: randomBytes(16).toString('hex'), name, salt, pinHash: pinHash(pin, salt), best: {}, daily: {} };
              data.players.push(created); return created;
            });
          } catch (e) { if (e.statusCode === 409) return send(res, 409, { error: e.message }); throw e; }
        } else {
          const data = await readStore();
          player = data.players.find(p => p.name.toLowerCase() === name.toLowerCase());
          if (!player || !sameHash(player.pinHash, pinHash(pin, player.salt))) return send(res, 401, { error: 'Player name or PIN is incorrect.' });
        }
        return send(res, 200, { token: sign({ role: 'player', id: player.id, exp: Date.now() + 30 * 86400000 }), player: { name: player.name, best: player.best || {} } });
      }
      if (session.role !== 'player') return send(res, 403, { error: 'Player login required.' });
      if ((b.action === 'submit' || b.action === 'submitMany') && Number(b.ver) !== PUZZLE_VERSION) return send(res, 409, { error: 'The puzzles were refreshed. Reload the game to get the new set.' });
      if (b.action === 'reset') {
        const ok = await updateStore(async data => { const p = data.players.find(x => x.id === session.id); if (!p) return false; p.best = {}; p.daily = {}; return true; });
        if (!ok) return send(res, 401, { error: 'Player account not found. Please log in again.' });
        return send(res, 200, { ok: true, best: {} });
      }
      if (b.action === 'submitMany') { // several times in ONE save: fewer writes, fewer clashes
        const items = Array.isArray(b.items) ? b.items.slice(0, 150) : [];
        const parsed = [];
        for (const it of items) {
          const time = Number(it && it.time);
          if (!Number.isInteger(time) || time < 1 || time > 86400) continue;
          if (it.daily) {
            const day = String(it.daily);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Math.abs(Date.parse(day + 'T00:00:00Z') - Date.parse(todaySG() + 'T00:00:00Z')) > 86400000) continue;
            parsed.push({ day, time });
          } else {
            const n = Number(it && it.n);
            if (!Number.isInteger(n) || n < 1 || n > 105) continue;
            parsed.push({ n, time });
          }
        }
        const saved = await updateStore(async data => {
          const p = data.players.find(x => x.id === session.id); if (!p) return null;
          p.best = p.best || {}; p.daily = p.daily || {}; let c = 0;
          for (const it of parsed) {
            if (it.day) { if (p.daily[it.day] === undefined || it.time < p.daily[it.day]) { p.daily[it.day] = it.time; c++; } }
            else { const k = String(it.n); if (p.best[k] === undefined || it.time < p.best[k]) { p.best[k] = it.time; c++; } }
          }
          return c;
        });
        if (saved === null) return send(res, 401, { error: 'Player account not found. Please log in again.' });
        return send(res, 200, { ok: true, saved, received: items.length });
      }
      if (b.action === 'submit') {
        const time = Number(b.time);
        if (!Number.isInteger(time) || time < 1 || time > 86400) return send(res, 400, { error: 'Invalid time.' });
        if (b.daily) {
          const day = String(b.daily);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Math.abs(Date.parse(day + 'T00:00:00Z') - Date.parse(todaySG() + 'T00:00:00Z')) > 86400000) return send(res, 400, { error: 'Invalid daily puzzle date.' });
          const best = await updateStore(async data => { const p = data.players.find(x => x.id === session.id); if (!p) return null; p.daily = p.daily || {}; if (p.daily[day] === undefined || time < p.daily[day]) p.daily[day] = time; return p.daily[day]; });
          if (best === null) return send(res, 401, { error: 'Player account not found. Please log in again.' });
          return send(res, 200, { ok: true, time, best });
        }
        const n = Number(b.n);
        if (!Number.isInteger(n) || n < 1 || n > 105) return send(res, 400, { error: 'Invalid puzzle number.' });
        const best = await updateStore(async data => { const p = data.players.find(x => x.id === session.id); if (!p) return null; p.best = p.best || {}; const key = String(n); if (p.best[key] === undefined || time < p.best[key]) p.best[key] = time; return p.best[key]; });
        if (best === null) return send(res, 401, { error: 'Player account not found. Please log in again.' });
        return send(res, 200, { ok: true, time, best });
      }
      return send(res, 400, { error: 'Unknown action.' });
    }
    if (req.method === 'GET') {
      if (!session || !['access', 'player'].includes(session.role)) return send(res, 401, { error: 'Please unlock the game first.' });
      const data = await readStore(), scores = leaderboard(data);
      const player = session.role === 'player' ? data.players.find(p => p.id === session.id) : null;
      const renew = player && session.exp - Date.now() < 25 * 86400000 ? sign({ role: 'player', id: player.id, exp: Date.now() + 30 * 86400000 }) : undefined;
      return send(res, 200, { ...scores, me: player ? { name: player.name, best: player.best || {} } : null, ...(renew ? { renew } : {}) });
    }
    res.setHeader('Allow', 'GET, POST'); return send(res, 405, { error: 'Method not allowed.' });
  } catch (e) {
    console.error('Sudoku API error:', e);
    return send(res, 500, { error: 'Could not access shared game data (' + String((e && e.name) || 'Error') + ': ' + String((e && e.message) || '').slice(0, 140) + '). Check Vercel Blob configuration.' });
  }
};
