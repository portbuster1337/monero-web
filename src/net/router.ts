// The single choke point for all network traffic of the wallet.
//
// Policy:
//  * .onion and clearnet nodes are only ever reached through Tor (in-browser
//    Tor via the chosen relay, or the system Tor daemon via the companion).
//  * local/LAN nodes are reached directly, but only after the user explicitly
//    added them (Tor cannot reach private addresses).
//  * I2P and anything else is refused. There is no code path that sends a
//    request to a public host without Tor.

import { parseNodeUrl, type NodeKind } from './addr.ts';
import { TorTransport, TorConnectError, type TorEntry, type TorStatus, type RawResponse } from './tor.ts';
import { md5Hex } from './md5.ts';
import type { TorStorage } from 'tor-js/wasm-file';

export type TorMode = 'builtin' | 'system';

export interface NetSettings {
  torMode: TorMode;
  /** builtin mode: "ws(s)://…" WebSocket bridge or "ip:port:certhash" tor-js gateway */
  relay: string;
  /** base URL of the companion server ("" = same origin), null if none */
  companion: string | null;
  /** normalized origins of local/LAN nodes the user approved for direct access */
  localNodes: string[];
}

export interface NetRequest {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  /** requests with different keys never share a Tor circuit */
  isolation?: string;
  timeoutMs?: number;
  username?: string;
  password?: string;
  signal?: AbortSignal;
  /** short label shown in the network activity log */
  purpose?: string;
}

export type Via = 'tor' | 'system-tor' | 'local';

export interface NetResponse extends RawResponse {
  via: Via;
}

export interface ActivityEntry {
  at: number;
  host: string;
  kind: NodeKind;
  via: Via | 'blocked';
  path: string;
  purpose?: string;
  status?: number;
  ms?: number;
  error?: string;
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

export function parseTorEntry(relay: string): TorEntry {
  const r = relay.trim();
  if (r === 'direct') return { kind: 'direct' };
  if (/^wss?:\/\//i.test(r)) return { kind: 'bridge', url: r };
  if (/^[^\s/]+:\d{1,5}:[A-Za-z0-9_-]{20,}$/.test(r)) return { kind: 'gateway', address: r };
  throw new PolicyError('Tor relay must be a ws:// or wss:// bridge URL, or a tor-js gateway address (ip:port:certhash)');
}

function randomId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const enc = new TextEncoder();

function parseDigestChallenge(header: string): Record<string, string> | null {
  const m = /Digest\s+(.*)/i.exec(header);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const part of m[1].match(/(\w+)=("[^"]*"|[^,]*)/g) || []) {
    const i = part.indexOf('=');
    out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim().replace(/^"|"$/g, '');
  }
  return out;
}

export function digestAuthHeader(ch: Record<string, string>, method: string, uri: string, user: string, pass: string, nc = 1, cnonce = randomId()): string {
  const realm = ch.realm ?? '';
  const nonce = ch.nonce ?? '';
  const qop = (ch.qop ?? '').split(',').map((s) => s.trim()).includes('auth') ? 'auth' : '';
  const ha1 = md5Hex(`${user}:${realm}:${pass}`);
  const ha2 = md5Hex(`${method}:${uri}`);
  const ncHex = nc.toString(16).padStart(8, '0');
  const response = qop ? md5Hex(`${ha1}:${nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`) : md5Hex(`${ha1}:${nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}"`;
  if (ch.algorithm) h += `, algorithm=${ch.algorithm}`;
  if (ch.opaque) h += `, opaque="${ch.opaque}"`;
  if (qop) h += `, qop=${qop}, nc=${ncHex}, cnonce="${cnonce}"`;
  return h;
}

export class NetRouter {
  #settings: NetSettings;
  #tor: TorTransport | null = null;
  #torStorage: TorStorage | undefined;
  #session = randomId();
  #salts = new Map<string, string>();
  #statusListeners = new Set<(s: TorStatus) => void>();
  #unsubTor: (() => void) | null = null;
  readonly activity: ActivityEntry[] = [];
  onActivity: ((e: ActivityEntry) => void) | null = null;

  constructor(settings: NetSettings, opts: { torStorage?: TorStorage } = {}) {
    this.#settings = { ...settings, localNodes: [...settings.localNodes] };
    this.#torStorage = opts.torStorage;
  }

  get settings(): NetSettings {
    return this.#settings;
  }

  get torStatus(): TorStatus {
    if (this.#settings.torMode === 'system') return { state: 'ready', message: 'Using the system Tor daemon' };
    return this.#tor?.status ?? { state: 'idle', message: 'Tor not started' };
  }

  get torLogs(): string[] {
    return this.#tor?.logs ?? [];
  }

  onTorStatus(fn: (s: TorStatus) => void): () => void {
    this.#statusListeners.add(fn);
    return () => this.#statusListeners.delete(fn);
  }

  #emitStatus(s: TorStatus) {
    for (const fn of this.#statusListeners) fn(s);
  }

  /** Apply new settings; restarts Tor if the relay changed. */
  configure(next: Partial<NetSettings>): void {
    const prev = this.#settings;
    this.#settings = { ...prev, ...next, localNodes: [...(next.localNodes ?? prev.localNodes)] };
    if (prev.relay !== this.#settings.relay || prev.torMode !== this.#settings.torMode) {
      this.#tor?.close();
      this.#unsubTor?.();
      this.#tor = null;
      this.#session = randomId(); // new relay -> new circuits, unlinkable to the old ones
      this.#emitStatus(this.torStatus);
    }
  }

  /** Forget all circuit isolation state, e.g. when a wallet is locked. */
  newIdentity(): void {
    this.#session = randomId();
  }

  /** Start Tor ahead of the first request. */
  async startTor(): Promise<void> {
    if (this.#settings.torMode === 'system') return;
    await this.#torTransport().start();
  }

  #torTransport(): TorTransport {
    if (!this.#tor) {
      const tor = new TorTransport(parseTorEntry(this.#settings.relay), { storage: this.#torStorage });
      this.#unsubTor = tor.onStatus((s) => this.#emitStatus(s));
      this.#tor = tor;
    }
    return this.#tor;
  }

  isolationFor(host: string, port: number, label = 'default'): string {
    return `${this.#session}:${label}:${host}:${port}:${this.#salts.get(`${host}:${port}`) ?? ''}`;
  }

  /** Use a brand-new Tor circuit for all further requests to this node. */
  rotateIsolation(url: string): void {
    const a = parseNodeUrl(url);
    this.#salts.set(`${a.host}:${a.port}`, randomId());
  }

  #log(e: ActivityEntry) {
    this.activity.push(e);
    if (this.activity.length > 300) this.activity.splice(0, this.activity.length - 300);
    this.onActivity?.(e);
  }

  /** Describe how a URL would be reached, or throw PolicyError if it may not be. */
  route(url: string): { kind: NodeKind; via: Via } {
    const addr = parseNodeUrl(url);
    switch (addr.kind) {
      case 'onion':
      case 'clearnet':
        return { kind: addr.kind, via: this.#settings.torMode === 'system' ? 'system-tor' : 'tor' };
      case 'local':
      case 'lan':
        if (!this.#settings.localNodes.includes(addr.url)) {
          throw new PolicyError(`${addr.host} is a ${addr.kind === 'local' ? 'local' : 'LAN'} address. Add it as your own node in Settings to allow a direct connection (Tor cannot reach private networks).`);
        }
        return { kind: addr.kind, via: 'local' };
      case 'i2p':
        throw new PolicyError('I2P nodes are not supported; use a .onion node instead');
    }
  }

  async request(req: NetRequest): Promise<NetResponse> {
    const u = new URL(req.url);
    const addr = parseNodeUrl(u.origin);
    const started = Date.now();
    const base: ActivityEntry = { at: started, host: addr.host, kind: addr.kind, via: 'blocked', path: u.pathname, purpose: req.purpose };
    let route: { kind: NodeKind; via: Via };
    try {
      route = this.route(u.origin);
    } catch (e) {
      this.#log({ ...base, error: (e as Error).message });
      throw e;
    }
    base.via = route.via;
    try {
      let res = await this.#send(route.via, req, addr.host, addr.port);
      if (res.status === 401 && req.username) {
        const ch = parseDigestChallenge(res.headers['www-authenticate'] || '');
        if (ch) {
          const auth = digestAuthHeader(ch, req.method ?? 'POST', u.pathname + u.search, req.username, req.password ?? '');
          res = await this.#send(route.via, { ...req, headers: { ...req.headers, Authorization: auth } }, addr.host, addr.port);
        }
      }
      this.#log({ ...base, status: res.status, ms: Date.now() - started });
      return { ...res, via: route.via };
    } catch (e) {
      this.#log({ ...base, ms: Date.now() - started, error: (e as Error).message });
      throw e;
    }
  }

  async #send(via: Via, req: NetRequest, host: string, port: number): Promise<RawResponse> {
    const method = req.method ?? 'POST';
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...req.headers };
    const isolation = req.isolation ?? this.isolationFor(host, port);
    const timeoutMs = req.timeoutMs ?? 180_000;
    if (via === 'tor') {
      const tor = this.#torTransport();
      const opts = { method, headers, body: req.body, timeoutMs, signal: req.signal };
      try {
        return await tor.fetch(req.url, { ...opts, isolationKey: isolation });
      } catch (e) {
        // A stream that failed to open (exit DNS failure, unreachable intro
        // point, …) keeps failing on the same circuit: retry once on a new one.
        if (!(e instanceof TorConnectError) || e.timedOut || req.signal?.aborted) throw e;
        if (!req.isolation) this.#salts.set(`${host}:${port}`, randomId());
        const retryKey = req.isolation ? `${req.isolation}:retry:${randomId()}` : this.isolationFor(host, port);
        return tor.fetch(req.url, { ...opts, isolationKey: retryKey });
      }
    }
    const companion = this.#settings.companion;
    if (via === 'system-tor' && companion === null) throw new PolicyError('System Tor mode needs the companion server');
    if (via === 'local' && companion === null) return this.#direct(req, method, headers, timeoutMs);
    const endpoint = `${companion ?? ''}${via === 'system-tor' ? '/api/proxy' : '/api/local'}`;
    const fwdHeaders: Record<string, string> = { 'x-xtw': '1', 'x-target': req.url, 'x-method': method, 'x-isolation': isolation };
    if (headers.Authorization) fwdHeaders.authorization = headers.Authorization;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: fwdHeaders,
      body: typeof req.body === 'string' ? enc.encode(req.body) : req.body ? new Uint8Array(req.body) : undefined,
      signal: req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      credentials: 'same-origin',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    const body = new Uint8Array(await res.arrayBuffer());
    if (!res.headers.get('x-upstream-status')) {
      throw new Error(`companion: ${res.status} ${new TextDecoder().decode(body).slice(0, 200)}`);
    }
    const out: Record<string, string> = {};
    const ct = res.headers.get('x-upstream-content-type');
    if (ct) out['content-type'] = ct;
    const wa = res.headers.get('x-upstream-www-authenticate');
    if (wa) out['www-authenticate'] = wa;
    return {
      status: Number(res.headers.get('x-upstream-status')),
      statusText: decodeURIComponent(res.headers.get('x-upstream-status-text') || ''),
      headers: out,
      body,
    };
  }

  /** Direct browser fetch: only ever used for user-approved local/LAN nodes. */
  async #direct(req: NetRequest, method: string, headers: Record<string, string>, timeoutMs: number): Promise<RawResponse> {
    const res = await fetch(req.url, {
      method,
      headers,
      body: typeof req.body === 'string' ? req.body : req.body ? new Uint8Array(req.body) : undefined,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: req.signal ? AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      out[k] = v;
    });
    return { status: res.status, statusText: res.statusText, headers: out, body: new Uint8Array(await res.arrayBuffer()) };
  }

  close(): void {
    this.#tor?.close();
    this.#tor = null;
  }
}
