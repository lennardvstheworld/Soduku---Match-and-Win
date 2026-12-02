// Vercel serverless function: shared fastest-time records, kept in ONE Vercel Blob file.
// GET  /api/records  -> { "12": {name,time}, ..., "d20261203": {name,time} }   (puzzle records + today's daily record)
// POST /api/records  { n, name, time }  or  { daily: "YYYY-MM-DD", name, time }  -> { won: true } or { won: false, rec }
// Set the env var BLOB_ACCESS to "public" if your Blob store is public (default: "private").
const PATH = "sudoku/records-v3.json";
const ACCESS = process.env.BLOB_ACCESS === "public" ? "public" : "private";
let blobLib;
const blob = async () => (blobLib = blobLib || (await import("@vercel/blob")));
const sgDay = (off = 0) => new Date(Date.now() + 8 * 3600e3 + off * 864e5).toISOString().slice(0, 10); // Singapore date

async function readAll() {
  const b = await blob();
  const r = await b.get(PATH, { access: ACCESS, useCache: false });
  if (!r || r.statusCode !== 200) return {};
  try { return JSON.parse(await new Response(r.stream).text()) || {}; } catch (e) { return {}; }
}

async function submit(key, name, t) {
  const b = await blob();
  for (let i = 0; i < 4; i++) {
    let etag = null;
    try { etag = (await b.head(PATH)).etag; } catch (e) { /* first write */ }
    const data = await readAll();
    const cur = data[key];
    if (cur && Number(cur.time) <= t) return { won: false, rec: cur };
    data[key] = { name, time: t };
    if (key[0] === "d") for (const k of Object.keys(data)) if (k[0] === "d" && k < key) delete data[k]; // drop older daily records
    try {
      await b.put(PATH, JSON.stringify(data), {
        access: ACCESS, addRandomSuffix: false, allowOverwrite: true,
        contentType: "application/json", cacheControlMaxAge: 60,
        ...(etag ? { ifMatch: etag } : {}),
      });
      return { won: true };
    } catch (e) {
      if (e && e.name === "BlobPreconditionFailedError") continue;
      throw e;
    }
  }
  throw new Error("busy");
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "GET") return res.status(200).json(await readAll());
    if (req.method === "POST") {
      const b = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
      const t = Number(b.time);
      const name = String(b.name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 16);
      let key;
      if (b.daily !== undefined) {
        const d = String(b.daily);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || ![sgDay(-1), sgDay(0), sgDay(1)].includes(d)) return res.status(400).json({ error: "invalid" });
        key = "d" + d.replace(/-/g, "");
      } else {
        const n = Number(b.n);
        if (!Number.isInteger(n) || n < 1 || n > 105) return res.status(400).json({ error: "invalid" });
        key = String(n);
      }
      if (!Number.isInteger(t) || t < 20 || t > 86400 || !name) return res.status(400).json({ error: "invalid" });
      return res.status(200).json(await submit(key, name, t));
    }
    res.status(405).json({ error: "method not allowed" });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "server error" });
  }
};
