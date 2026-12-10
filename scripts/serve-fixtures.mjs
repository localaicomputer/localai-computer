// Tiny static server for fixtures/v1 at /data/v1/*, with the CORS header the real site will send.
// Usage: node scripts/serve-fixtures.mjs [port]   (default 8787)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
export function serve(port = 8787) {
  const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^\/data\//, "/");
    res.setHeader("access-control-allow-origin", "*");
    try {
      const body = await readFile(join(root, path));
      res.writeHead(200, { "content-type": "application/json" }).end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8787);
  await serve(port);
  console.log(`fixtures on http://127.0.0.1:${port}/data/v1/`);
}
