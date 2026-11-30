// Vercel serverless function: shared fastest-time records, kept in ONE Vercel Blob file.
// GET  /api/records  -> { "12": { name, time }, ... }
// POST /api/records  { n, name, time } -> { won: true } or { won: false, rec }
// Set the env var BLOB_ACCESS to "public" if your Blob store is public (default: "private").
const PATH = "sudoku/records.json";
const ACCESS = process.env.BLOB_ACCESS === "public" ? "public" : "private";
let blobLib;
const blob = async () => (blobLib = blobLib || (await import("@vercel/blob")));

async function readAll() {
  const b = await blob();
  const r = await b.get(PATH, { access: ACCESS, useCache: false });
  if (!r || r.statusCode !== 200) return {};          // no records yet
  try { return JSON.parse(await new Response(r.stream).text()) || {}; } catch (e) { return {}; }
}

async function submit(n, name, t) {
  const b = await blob();
  for (let i = 0; i < 4; i++) {
    let etag = null;
    try { etag = (await b.head(PATH)).etag; } catch (e) { /* first write: file doesn't exist yet */ }
    const data = await readAll();
    const cur = data[n];
    if (cur && Number(cur.time) <= t) return { won: false, rec: cur };
    data[n] = { name, time: t };
    try {
      await b.put(PATH, JSON.stringify(data), {
        access: ACCESS, addRandomSuffix: false, allowOverwrite: true,
        contentType: "application/json", cacheControlMaxAge: 60,
        ...(etag ? { ifMatch: etag } : {}),
      });
      return { won: true };
    } catch (e) {
      if (e && e.name === "BlobPreconditionFailedError") continue; // someone else saved first: re-read and retry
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
      const n = Number(b.n), t = Number(b.time);
      const name = String(b.name || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 16);
      if (!Number.isInteger(n) || n < 1 || n > 100 || !Number.isInteger(t) || t < 20 || t > 86400 || !name)
        return res.status(400).json({ error: "invalid" });
      return res.status(200).json(await submit(n, name, t));
    }
    res.status(405).json({ error: "method not allowed" });
  } catch (e) {
    console.error(e);                                   // visible in Vercel > Logs
    res.status(500).json({ error: "server error" });
  }
};
