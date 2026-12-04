import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { HTML_SECURITY_HEADERS } from '../worker/security-headers.js';
// Local static server for the browser tests. HTML gets the same security headers
// (CSP, no framing) as the Worker adds in production, so the tests run under them.
const root = resolve('site');
const types = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.json': 'application/json', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.png': 'image/png', '.svg': 'image/svg+xml',
};
http.createServer(async (req, res) => {
  const path = resolve(root, '.' + new URL(req.url, 'http://localhost').pathname.replace(/\/$/, '/index.html'));
  if (!path.startsWith(root + '/')) { res.writeHead(403).end(); return; }
  try {
    const content = await readFile(path);
    const type = types[extname(path)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, ...(type.startsWith('text/html') ? HTML_SECURITY_HEADERS : {}) });
    res.end(content);
  } catch { res.writeHead(404).end(); }
}).listen(4173, '127.0.0.1');
