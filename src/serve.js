// Serves public/ locally so you can try the addon in Nuvio before deploying.
// Nuvio must be on the same Wi-Fi; use the network address printed below.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join, normalize } from 'node:path';

const PORT = Number(process.env.PORT) || 7000;
const ROOT = 'public';

createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join(ROOT, path === '/' ? 'index.html' : path);
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': file.endsWith('.json') ? 'application/json' : 'text/html; charset=utf-8',
      'access-control-allow-origin': '*',
    });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}).listen(PORT, () => {
  const ips = Object.values(networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal);
  console.log(`Serving ${ROOT}/ on port ${PORT}. Add this URL in Nuvio:`);
  for (const ip of ips) console.log(`  http://${ip.address}:${PORT}/manifest.json`);
});
