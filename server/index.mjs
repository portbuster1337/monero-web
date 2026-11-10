#!/usr/bin/env node
// Companion server for the wallet web client.
//
//  * serves the built web app with strict security headers
//  * /tor        WebSocket <-> TCP bridge to Tor relays for the in-browser Tor
//                client. Only Tor relay addresses can be dialed and the bridge
//                only ever sees TLS-encrypted Tor link traffic.
//  * /api/proxy  optional: forward node RPC through a local Tor daemon (SOCKS5)
//  * /api/local  optional: reach a node on this machine or the LAN (direct,
//                private addresses only)

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { RelayAllowlist, isNonPublicIp } from './relays.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;

// ---------------------------------------------------------------- options --

function parseArgs(argv) {
  const opts = {
    host: process.env.XTW_HOST || '127.0.0.1',
    port: Number(process.env.XTW_PORT || 8787),
    dist: path.join(HERE, '..', 'dist'),
    socks: process.env.XTW_SOCKS || 'auto',
    public: false,
    allowOrigins: [],
    allowHosts: [],
    connectSrc: [],
    relayCheck: true,
    quiet: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === '--host') opts.host = next();
    else if (a === '--port') opts.port = Number(next());
    else if (a === '--dist') opts.dist = path.resolve(next());
    else if (a === '--socks') opts.socks = next();
    else if (a === '--no-socks') opts.socks = 'off';
    else if (a === '--public') opts.public = true;
    else if (a === '--allow-origin') opts.allowOrigins.push(next());
    else if (a === '--allow-host') opts.allowHosts.push(next().toLowerCase());
    else if (a === '--connect-src') opts.connectSrc.push(next());
    else if (a === '--no-relay-check') opts.relayCheck = false;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node server/index.mjs [options]

  --host <ip>            listen address (default 127.0.0.1)
  --port <n>             listen port (default 8787)
  --dist <dir>           built web app directory (default ./dist)
  --socks <host:port>    local Tor SOCKS5 proxy for "System Tor" mode (default: auto-detect 9050/9150)
  --no-socks             disable the System Tor mode
  --public               relay-only mode for hosting a public Tor bridge: disables the
                         SOCKS and local-node proxies and accepts bridge clients from any
                         web origin (restrict with --allow-origin)
  --allow-origin <url>   web origin allowed to use the bridge (repeatable, or "*")
  --allow-host <host>    extra Host header value accepted (e.g. a LAN name you serve on)
  --connect-src <src>    extra CSP connect-src source (e.g. wss://bridge.example)
  --no-relay-check       do not restrict the bridge to known Tor relays (testing only)`);
      process.exit(0);
    } else throw new Error(`unknown option ${a}`);
  }
  return opts;
}

const opts = parseArgs(process.argv);
const log = opts.quiet ? { info() {}, warn() {}, error: console.error } : console;

// ------------------------------------------------------------- utilities --

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  const h = hostHeader.toLowerCase();
  if (opts.public) return true;
  const ports = [`:${opts.port}`];
  const base = ['127.0.0.1', 'localhost', '[::1]'];
  if (!['0.0.0.0', '::', '127.0.0.1', 'localhost', '::1'].includes(opts.host)) base.push(opts.host.includes(':') ? `[${opts.host}]` : opts.host);
  if (base.some((b) => ports.some((p) => h === b + p))) return true;
  return opts.allowHosts.includes(h) || opts.allowHosts.includes(h.replace(/:\d+$/, ''));
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  return !!origin && (origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`);
}

function originAllowedForBridge(req) {
  const origin = req.headers.origin;
  if (opts.allowOrigins.includes('*')) return true;
  // A public bridge serves any page unless restricted with --allow-origin;
  // a local one only its own page, so random websites can't use it.
  if (opts.public && !opts.allowOrigins.length) return true;
  if (!origin) return opts.public; // non-browser clients
  if (sameOrigin(req)) return true;
  return opts.allowOrigins.includes(origin);
}

function securityHeaders(req) {
  const host = req.headers.host || `${opts.host}:${opts.port}`;
  const connect = ["'self'", `ws://${host}`, `wss://${host}`, ...opts.connectSrc].join(' ');
  return {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self'",
      `connect-src ${connect} data:`,
      "img-src 'self' data: blob:",
      "style-src 'self'",
      "font-src 'self'",
      "manifest-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()',
  };
}

function send(res, req, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { ...securityHeaders(req), 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ------------------------------------------------------- static web app --

function serveStatic(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, req, 400, 'bad request');
  }
  let file = path.normalize(path.join(opts.dist, urlPath));
  const rel = path.relative(opts.dist, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return send(res, req, 403, 'forbidden');
  if (urlPath.endsWith('/')) file = path.join(file, 'index.html');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    if (path.extname(urlPath)) return send(res, req, 404, 'not found');
    file = path.join(opts.dist, 'index.html'); // SPA fallback
    if (!fs.existsSync(file)) return send(res, req, 503, 'web app not built: run `npm run build`');
  }
  const ext = path.extname(file).toLowerCase();
  const immutable = file.includes(`${path.sep}assets${path.sep}`);
  res.writeHead(200, {
    ...securityHeaders(req),
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------- System Tor (SOCKS) --

let socksAddr = null; // "host:port" once a reachable SOCKS proxy is known

function tcpReachable(hostPort, timeoutMs = 1500) {
  const i = hostPort.lastIndexOf(':');
  const host = hostPort.slice(0, i).replace(/^\[|\]$/g, '');
  const port = Number(hostPort.slice(i + 1));
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

async function detectSocks() {
  if (opts.public || opts.socks === 'off') return null;
  const candidates = opts.socks === 'auto' ? ['127.0.0.1:9050', '127.0.0.1:9150'] : [opts.socks];
  for (const c of candidates) if (await tcpReachable(c)) return c;
  return null;
}

const socksAgents = new Map(); // isolation key -> agent (Tor isolates circuits per SOCKS credentials)

function socksAgentFor(isolation) {
  const key = isolation || 'default';
  let agent = socksAgents.get(key);
  if (!agent) {
    if (socksAgents.size > 64) {
      const oldest = socksAgents.keys().next().value;
      socksAgents.get(oldest)?.destroy?.();
      socksAgents.delete(oldest);
    }
    const user = encodeURIComponent(key.slice(0, 200));
    agent = new SocksProxyAgent(`socks5h://${user}:x@${socksAddr}`, { timeout: 120_000 });
    socksAgents.set(key, agent);
  }
  return agent;
}

// ------------------------------------------------------ outgoing requests --

function classifyHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h.endsWith('.onion')) return 'onion';
  if (h.endsWith('.i2p')) return 'i2p';
  if (net.isIP(h)) return isNonPublicIp(h) ? 'private' : 'public';
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.lan') ||
    h.endsWith('.home.arpa') || h.endsWith('.internal') || !h.includes('.')) return 'private';
  return 'public';
}

function doRequest(target, { method, body, agent, headers = {}, rejectUnauthorized = true, timeoutMs = 180_000 }) {
  const lib = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(target, {
      method,
      agent,
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'monero-wallet', ...headers, ...(body?.length ? { 'Content-Length': body.length } : {}) },
      rejectUnauthorized,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 256 * 1024 * 1024) {
          req.destroy(new Error('response too large'));
        } else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, statusText: res.statusMessage, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (body?.length) req.write(body);
    req.end();
  });
}

const FORWARDED_REQ_HEADERS = ['authorization'];
const FORWARDED_RES_HEADERS = ['content-type', 'www-authenticate'];

async function handleForward(req, res, mode) {
  if (req.method !== 'POST') return send(res, req, 405, 'method not allowed');
  if (!hostAllowed(req.headers.host) || !sameOrigin(req) || req.headers['x-xtw'] !== '1') {
    return send(res, req, 403, 'forbidden');
  }
  let target;
  try {
    target = new URL(String(req.headers['x-target'] || ''));
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error();
  } catch {
    return send(res, req, 400, 'bad x-target');
  }
  const kind = classifyHost(target.hostname);
  const method = String(req.headers['x-method'] || 'POST').toUpperCase();
  if (!['GET', 'POST'].includes(method)) return send(res, req, 400, 'bad method');
  const headers = {};
  for (const h of FORWARDED_REQ_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];

  let agent;
  let rejectUnauthorized = true;
  if (mode === 'tor') {
    if (!socksAddr) return send(res, req, 503, 'no Tor SOCKS proxy available');
    if (kind === 'private' || kind === 'i2p') return send(res, req, 400, `refusing to send ${kind} address over Tor`);
    agent = socksAgentFor(String(req.headers['x-isolation'] || ''));
  } else {
    if (kind !== 'private') return send(res, req, 400, 'local proxy only reaches local/LAN addresses');
    // Resolve here and verify every address is private, so a DNS name can't
    // be used to make a direct (non-Tor) connection to the internet.
    const host = target.hostname.replace(/^\[|\]$/g, '');
    let addrs;
    try {
      addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
    } catch (e) {
      return send(res, req, 502, `cannot resolve ${host}: ${e.code || e.message}`);
    }
    if (!addrs.length || addrs.some((a) => !isNonPublicIp(a.address))) {
      return send(res, req, 400, 'local proxy only reaches private addresses');
    }
    rejectUnauthorized = req.headers['x-allow-self-signed'] !== '1';
  }

  try {
    const body = await readBody(req);
    const r = await doRequest(target, { method, body, agent, headers, rejectUnauthorized });
    const out = { ...securityHeaders(req), 'Cache-Control': 'no-store', 'X-Upstream-Status': String(r.status), 'X-Upstream-Status-Text': encodeURIComponent(r.statusText || '') };
    for (const h of FORWARDED_RES_HEADERS) if (r.headers[h]) out[`X-Upstream-${h}`] = String(r.headers[h]);
    res.writeHead(200, { ...out, 'Content-Type': 'application/octet-stream' });
    res.end(r.body);
  } catch (e) {
    send(res, req, 502, `upstream error: ${e.code || e.message}`);
  }
}

// ----------------------------------------------------------- Tor bridge --

const relays = new RelayAllowlist({ log, disabled: !opts.relayCheck });
const MAX_TUNNELS_PER_IP = 96;
const tunnelsByIp = new Map();
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });

function handleBridge(ws, req, target) {
  const ip = req.socket.remoteAddress;
  tunnelsByIp.set(ip, (tunnelsByIp.get(ip) || 0) + 1);
  const i = target.lastIndexOf(':');
  const host = target.slice(0, i).replace(/^\[|\]$/g, '');
  const port = Number(target.slice(i + 1));
  const sock = net.connect({ host, port });
  let connected = false;
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    tunnelsByIp.set(ip, Math.max(0, (tunnelsByIp.get(ip) || 1) - 1));
    sock.destroy();
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000);
  };
  sock.setNoDelay(true);
  sock.setTimeout(20_000, () => {
    if (!connected) {
      if (ws.readyState === ws.OPEN) ws.send('ERR connect timeout');
      finish();
    }
  });
  sock.once('connect', () => {
    connected = true;
    sock.setTimeout(0);
    sock.setKeepAlive(true, 60_000);
    if (ws.readyState === ws.OPEN) ws.send('OK');
  });
  sock.on('data', (chunk) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(chunk, { binary: true });
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      sock.pause();
      const wait = setInterval(() => {
        if (ws.readyState !== ws.OPEN || ws.bufferedAmount < 1024 * 1024) {
          clearInterval(wait);
          sock.resume();
        }
      }, 20);
    }
  });
  sock.on('end', () => {
    if (ws.readyState === ws.OPEN) ws.send('FIN');
  });
  sock.on('close', finish);
  sock.on('error', (e) => {
    if (!connected && ws.readyState === ws.OPEN) ws.send(`ERR ${e.code || 'connect failed'}`);
    finish();
  });
  ws.on('message', (data, isBinary) => {
    if (!isBinary) {
      if (String(data) === 'FIN') sock.end();
      return;
    }
    if (!connected) return finish(); // protocol violation: data before OK
    if (!sock.write(data)) {
      ws.pause();
      sock.once('drain', () => ws.resume());
    }
  });
  ws.on('close', finish);
  ws.on('error', finish);
}

// --------------------------------------------------------------- server --

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/info') {
    if (!hostAllowed(req.headers.host)) return send(res, req, 403, 'forbidden');
    return send(res, req, 200, JSON.stringify({
      app: 'xmr-tor-wallet',
      version: VERSION,
      bridge: true,
      systemTor: !!socksAddr,
      localNodes: !opts.public,
      relayList: { ready: relays.ready, size: relays.addrs.size, source: relays.source, updatedAt: relays.updatedAt },
    }), 'application/json; charset=utf-8');
  }
  if (url.pathname === '/api/proxy' && !opts.public) return handleForward(req, res, 'tor');
  if (url.pathname === '/api/local' && !opts.public) return handleForward(req, res, 'local');
  if (url.pathname.startsWith('/api/')) return send(res, req, 404, 'not found');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, req, 405, 'method not allowed');
  if (opts.public && !fs.existsSync(path.join(opts.dist, 'index.html'))) return send(res, req, 200, 'Tor bridge for xmr-tor-wallet');
  if (!hostAllowed(req.headers.host)) return send(res, req, 403, 'forbidden (unexpected Host header; see --allow-host)');
  return serveStatic(req, res);
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const reject = (code, msg) => {
    socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  if (url.pathname !== '/tor') return reject(404, 'Not Found');
  if (!opts.public && !hostAllowed(req.headers.host)) return reject(403, 'Forbidden');
  if (!originAllowedForBridge(req)) return reject(403, 'Forbidden');
  if ((tunnelsByIp.get(req.socket.remoteAddress) || 0) >= MAX_TUNNELS_PER_IP) return reject(429, 'Too Many Requests');
  const target = url.searchParams.get('target') || '';
  const why = relays.check(target);
  if (why) return reject(403, 'Forbidden');
  wss.handleUpgrade(req, socket, head, (ws) => handleBridge(ws, req, target));
});

async function main() {
  relays.start().catch((e) => log.warn(`[relays] ${e.message}`));
  socksAddr = await detectSocks();
  server.listen(opts.port, opts.host, () => {
    const shown = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
    log.info(`xmr-tor-wallet ${VERSION} listening on http://${shown}:${opts.port}`);
    log.info(`  Tor bridge: ws://${shown}:${opts.port}/tor${opts.public ? ' (public relay mode)' : ''}`);
    log.info(`  System Tor (SOCKS): ${socksAddr || 'not available'}`);
    if (!opts.public) log.info('  Local/LAN node proxy: enabled (private addresses only)');
  });
  // re-detect a Tor daemon that is started later
  setInterval(async () => {
    if (!socksAddr) socksAddr = await detectSocks();
  }, 30_000).unref();
}

main();
