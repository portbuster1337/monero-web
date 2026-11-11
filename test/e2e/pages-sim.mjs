// Emulates a static host for testing: HTTPS, the site under a sub-path
// (/<repo>/), static files only (GET/HEAD), and a log of every request.
//   node test/e2e/pages-sim.mjs [port] [base] [--codeberg]
// Default: GitHub Pages (no custom headers; Jekyll drops "_" files).
// --codeberg: Codeberg Pages / git-pages, which applies the site's _headers
// file (first matching rule wins).
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const codeberg = process.argv.includes('--codeberg');
const port = Number(positional[0] || 8443);
const base = positional[1] || '/monero-web/';
const root = process.env.SITE_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist');
const certDir = '/tmp/opencode/pages-cert';
const logFile = '/tmp/opencode/pages-sim.log';

if (!fs.existsSync(`${certDir}/cert.pem`)) {
  fs.mkdirSync(certDir, { recursive: true });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', `${certDir}/key.pem`, '-out', `${certDir}/cert.pem`], { stdio: 'ignore' });
}

/** _headers rules: [{ path, headers: [[name, value]] }] */
function headerRules() {
  const file = path.join(root, '_headers');
  if (!codeberg || !fs.existsSync(file)) return [];
  const rules = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) rules.push({ path: line.trim(), headers: [] });
    else if (rules.length) {
      const i = line.indexOf(':');
      rules.at(-1).headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  }
  return rules;
}

function matchHeaders(urlPath) {
  const segs = urlPath.replace(/^\//, '').split('/');
  for (const r of headerRules()) {
    const rs = r.path.replace(/^\//, '').split('/');
    const splat = rs.at(-1) === '*';
    if (!splat && rs.length !== segs.length) continue;
    if (rs.every((s, i) => s === '*' || segs[i] === s)) return Object.fromEntries(r.headers);
  }
  return {};
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8' };
const log = fs.createWriteStream(logFile, { flags: 'a' });
const SERVER = codeberg ? { Server: 'git-pages', 'X-Content-Type-Options': 'nosniff' } : { 'Access-Control-Allow-Origin': '*', Server: 'GitHub.com' };

https.createServer({ key: fs.readFileSync(`${certDir}/key.pem`), cert: fs.readFileSync(`${certDir}/cert.pem`) }, (req, res) => {
  log.write(`${new Date().toISOString()} ${req.method} ${req.url}\n`);
  const reply = (status, body = '', type = 'text/html; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'max-age=600', ...SERVER });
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
  if (path.basename(file).startsWith('_')) return reply(404, codeberg ? '<h1>404</h1>' : '<h1>404 (Jekyll drops _files)</h1>');
  const data = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'max-age=600', ...SERVER, ...matchHeaders(url.pathname), 'Content-Length': data.length });
  res.end(req.method === 'HEAD' ? undefined : data);
}).listen(port, '127.0.0.1', () => console.log(`${codeberg ? 'Codeberg Pages' : 'GitHub Pages'} emulator: https://127.0.0.1:${port}${base} (log: ${logFile})`));
