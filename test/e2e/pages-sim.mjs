// Emulates GitHub Pages for testing: HTTPS, the site under a sub-path
// (/<repo>/), static files only (GET/HEAD), GitHub-like headers (no CSP or
// other security headers), and a log of every request it gets.
//   node test/e2e/pages-sim.mjs [port] [base]
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const port = Number(process.argv[2] || 8443);
const base = process.argv[3] || '/xmr-tor-wallet/';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist');
const certDir = '/tmp/opencode/pages-cert';
const logFile = '/tmp/opencode/pages-sim.log';

if (!fs.existsSync(`${certDir}/cert.pem`)) {
  fs.mkdirSync(certDir, { recursive: true });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', `${certDir}/key.pem`, '-out', `${certDir}/cert.pem`], { stdio: 'ignore' });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8' };
const log = fs.createWriteStream(logFile, { flags: 'a' });

https.createServer({ key: fs.readFileSync(`${certDir}/key.pem`), cert: fs.readFileSync(`${certDir}/cert.pem`) }, (req, res) => {
  log.write(`${new Date().toISOString()} ${req.method} ${req.url}\n`);
  const reply = (status, body = '', type = 'text/html; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=600', Server: 'GitHub.com' });
    res.end(body);
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, 'Method Not Allowed');
  const url = new URL(req.url, 'https://x');
  if (url.pathname === base.slice(0, -1)) {
    res.writeHead(301, { Location: base });
    return res.end();
  }
  if (!url.pathname.startsWith(base)) return reply(404, '<h1>404</h1>');
  let rel = decodeURIComponent(url.pathname.slice(base.length)) || 'index.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(root, rel));
  if (path.relative(root, file).startsWith('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) return reply(404, '<h1>404</h1>');
  if (path.basename(file).startsWith('_')) return reply(404, '<h1>404 (Jekyll drops _files)</h1>');
  const data = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=600', Server: 'GitHub.com', 'Content-Length': data.length });
  res.end(req.method === 'HEAD' ? undefined : data);
}).listen(port, '127.0.0.1', () => console.log(`GitHub Pages emulator: https://127.0.0.1:${port}${base} (log: ${logFile})`));
