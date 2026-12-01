// Minimal static server for the AX e2e test page. Usage: node serve.js [port]
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = Number(process.argv[2]) || 3999;
const dir = __dirname;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript' };

http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);

  // --- JSON API endpoints for the response-body (gap #14) checks ------------
  // Real fetch/XHR targets on the same origin, so a page script can trigger
  // them and the extension can then read the recorded body back.
  if (urlPath === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, message: 'pong', answer: 42, items: ['alpha', 'beta'] }));
  }
  if (urlPath === '/api/big') {
    const rows = [];
    for (let i = 0; i < 400; i++) rows.push({ i, label: 'row-' + i, note: 'x'.repeat(30) });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, count: rows.length, rows }));
  }
  if (urlPath === '/api/slow') {
    // Slow enough that waitFor{networkIdle} has something real to wait on.
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, slow: true }));
    }, 900);
    return;
  }
  if (urlPath === '/api/status500') {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: 'boom' }));
  }
  if (urlPath === '/api/blob') {
    // A streamed body: Chrome's getResponseBody cache does NOT keep these, so
    // this endpoint exists to prove the failure path reports honestly.
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Transfer-Encoding': 'chunked' });
    res.write('{"ok":true,"str');
    setTimeout(() => { res.end('eamed":true}'); }, 120);
    return;
  }

  let file = path.join(dir, urlPath === '/' ? 'editor.html' : urlPath);
  // prevent path traversal
  if (!file.startsWith(dir)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(port, '127.0.0.1', () => {
  console.log('AX e2e static server on http://127.0.0.1:' + port + '/');
});