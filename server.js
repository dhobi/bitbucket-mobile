#!/usr/bin/env node
// Optional: serves the app and proxies /api/2.0/* to api.bitbucket.org.
// Only needed if your browser blocks loading step logs directly. No dependencies, Node 18+.
//   node server.js            -> http://0.0.0.0:8080
//   PORT=3000 HOST=127.0.0.1 node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = +process.env.PORT || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname.startsWith('/api/2.0/')) {
    if (req.method !== 'GET' && req.method !== 'POST') { res.writeHead(405); return res.end(); }
    const headers = {};
    for (const h of ['authorization', 'range', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];
    try {
      // fetch follows redirects (e.g. to signed log URLs) and drops Authorization on cross-origin hops.
      const up = await fetch('https://api.bitbucket.org' + url.pathname.slice(4) + url.search, { method: req.method, headers });
      const out = { 'x-bbm-proxy': '1', 'cache-control': 'no-store' };
      for (const h of ['content-type', 'content-range']) if (up.headers.get(h)) out[h] = up.headers.get(h);
      res.writeHead(up.status, out);
      return res.end(Buffer.from(await up.arrayBuffer()));
    } catch (err) {
      res.writeHead(502, { 'content-type': 'text/plain', 'x-bbm-proxy': '1' });
      return res.end('Upstream error: ' + err.message);
    }
  }

  const file = FILES[url.pathname];
  if (!file) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(path.join(__dirname, file), (err, data) => {
    if (err) { res.writeHead(500); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] });
    res.end(data);
  });
}).listen(PORT, HOST, () => console.log(`Bitbucket Mobile on http://${HOST}:${PORT}`));
