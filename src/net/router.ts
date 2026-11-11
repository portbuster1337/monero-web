// The single choke point for all network traffic of the wallet.
//
// Policy:
//  * .onion and clearnet nodes are only ever reached through Tor (the Tor
//    client running inside this page).
//  * local/LAN nodes are reached directly by the browser, but only after the
//    user explicitly added one as their own node (Tor cannot reach private
//    networks).
//  * I2P and anything else is refused. There is no code path that sends a
//    request to a public host without Tor.

import { parseNodeUrl, type NodeKind } from './addr.ts';
import { TorTransport, TorConnectError, type TorStatus, type RawResponse } from './tor.ts';
import { parseRelayList } from './relays.ts';
import { anySignal, timeoutSignal } from './signals.ts';
import { md5Hex } from './md5.ts';
import type { TorStorage } from 'tor-js/wasm-file';

export interface NetSettings {
  /** Tor relay entry points, in order of preference (see relays.ts) */
  relays: string[];
  /** normalized origins of local/LAN nodes the user approved for direct access */
  localNodes: string[];
  /**
   * The browser itself routes all traffic over Tor (Tor Browser, Brave's Tor
   * windows): use plain fetch() instead of the in-page Tor client. Only set
   * after probeBrowserTor() proved it.
   */
  browserTor?: boolean;
}

/** monero.fail's onion mirror: reachable (with CORS) only if the browser uses Tor */
export const BROWSER_TOR_PROBE = 'http://livk2fpdv4xjnjrbxfz2tw3ptogqacn2dwfzxbxr3srinryxrcewemid.onion/api/v1/nodes/?crypto=monero&network=stagenet&type=onion&per_page=1';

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

export type Via = 'tor' | 'local';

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
  /** response size */
  bytes?: number;
  error?: string;
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

function randomId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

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

/** Explain why a direct request to the user's own node failed (CORS, mixed content…). */
export function explainDirectFailure(url: string, e: unknown): string {
  const pageHttps = typeof location !== 'undefined' && location.protocol === 'https:';
  const u = new URL(url);
  const hints: string[] = [];
  if (pageHttps && u.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
    hints.push('this page is https, so browsers block plain-http LAN addresses: enable https on the node (--rpc-ssl) or use its .onion address');
  }
  hints.push(`the node must allow this page: start monerod with --rpc-access-control-origins ${typeof location !== 'undefined' ? location.origin : '<this site>'}`);
  return `Could not reach your node at ${u.host} (${(e as Error).message}). Check that ${hints.join('; and ')}.`;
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
    this.#settings = { relays: [...settings.relays], localNodes: [...settings.localNodes], browserTor: !!settings.browserTor };
    this.#torStorage = opts.torStorage;
  }

  get settings(): NetSettings {
    return this.#settings;
  }

  get torStatus(): TorStatus {
    if (this.#settings.browserTor) return { state: 'ready', message: "Using this browser's own Tor connection (Tor Browser)", via: 'browser' };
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

  /** Apply new settings; restarts Tor if the relays changed. */
  configure(next: Partial<NetSettings>): void {
    const prev = this.#settings;
    this.#settings = { relays: [...(next.relays ?? prev.relays)], localNodes: [...(next.localNodes ?? prev.localNodes)], browserTor: next.browserTor ?? prev.browserTor };
    if (prev.browserTor !== this.#settings.browserTor) this.#emitStatus(this.torStatus);
    if (prev.relays.join('\n') !== this.#settings.relays.join('\n')) {
      this.#tor?.close();
      this.#unsubTor?.();
      this.#tor = null;
      this.#session = randomId(); // new relays -> new circuits, unlinkable to the old ones
      this.#emitStatus(this.torStatus);
    }
  }

  /** Forget all circuit isolation state, e.g. when a wallet is locked. */
  newIdentity(): void {
    this.#session = randomId();
  }

  /** Start Tor ahead of the first request. */
  async startTor(): Promise<void> {
    if (this.#settings.browserTor) return;
    await this.#torTransport().start();
  }

  /**
   * True if this browser itself sends traffic over Tor (Tor Browser, Brave's
   * Tor windows). The probe fetches an .onion URL: normal browsers refuse to
   * resolve .onion names at all (RFC 7686), so nothing leaves the machine
   * unless the browser uses Tor.
   */
  static async probeBrowserTor(timeoutMs = 45_000): Promise<boolean> {
    try {
      const res = await fetch(BROWSER_TOR_PROBE, { mode: 'cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: timeoutSignal(timeoutMs) });
      return res.ok && Array.isArray((await res.json())?.nodes);
    } catch {
      return false;
    }
  }

  #torTransport(): TorTransport {
    if (!this.#tor) {
      let entries;
      try {
        entries = parseRelayList(this.#settings.relays);
      } catch (e) {
        throw new PolicyError((e as Error).message);
      }
      if (!entries.length) throw new PolicyError('No Tor relay configured. Add one in Settings → Connection.');
      const tor = new TorTransport(entries, { storage: this.#torStorage });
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
        return { kind: addr.kind, via: 'tor' };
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
      this.#log({ ...base, status: res.status, ms: Date.now() - started, bytes: res.body.length });
      return { ...res, via: route.via };
    } catch (e) {
      this.#log({ ...base, ms: Date.now() - started, error: (e as Error).message });
      throw e;
    }
  }

  async #send(via: Via, req: NetRequest, host: string, port: number): Promise<RawResponse> {
    const method = req.method ?? 'POST';
    // Content-Type only with a body: a plain GET stays a "simple" CORS request
    // (no preflight), which matters when the browser's own Tor is used.
    const headers: Record<string, string> = req.body !== undefined ? { 'Content-Type': 'application/json', ...req.headers } : { ...req.headers };
    const isolation = req.isolation ?? this.isolationFor(host, port);
    const timeoutMs = req.timeoutMs ?? 180_000;
    if (via === 'local') return this.#direct(req, method, headers, timeoutMs);
    if (this.#settings.browserTor) return this.#direct(req, method, headers, timeoutMs, true);
    const tor = this.#torTransport();
    const opts = { method, headers, body: req.body, timeoutMs, signal: req.signal };
    try {
      return await tor.fetch(req.url, { ...opts, isolationKey: isolation });
    } catch (e) {
      // A stream that failed to open (exit DNS failure, unreachable intro
      // point, …) or stopped delivering data keeps failing on the same
      // circuit: retry once on a new one.
      if (!(e instanceof TorConnectError) || (e.timedOut && !e.stalled) || req.signal?.aborted) throw e;
      if (!req.isolation) this.#salts.set(`${host}:${port}`, randomId());
      const retryKey = req.isolation ? `${req.isolation}:retry:${randomId()}` : this.isolationFor(host, port);
      return tor.fetch(req.url, { ...opts, isolationKey: retryKey });
    }
  }

  /**
   * Plain browser fetch: only for user-approved local/LAN nodes, or for
   * remote nodes when the browser itself is proven to route over Tor.
   */
  async #direct(req: NetRequest, method: string, headers: Record<string, string>, timeoutMs: number, overBrowserTor = false): Promise<RawResponse> {
    const addr = parseNodeUrl(new URL(req.url).origin);
    if (overBrowserTor && (addr.kind === 'local' || addr.kind === 'lan')) throw new PolicyError('internal: private address on the Tor path');
    const init: RequestInit & { targetAddressSpace?: string } = {
      method,
      headers,
      body: typeof req.body === 'string' ? req.body : req.body ? new Uint8Array(req.body) : undefined,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: anySignal([req.signal, timeoutSignal(timeoutMs)]),
      // Chrome's Local Network Access: lets an https page reach a plain-http
      // node on this machine/LAN after the user allows it ("loopback" for
      // localhost, "local" for the LAN); ignored by other browsers.
      targetAddressSpace: overBrowserTor ? undefined : addr.kind === 'local' ? 'loopback' : 'local',
    };
    if (overBrowserTor) delete init.targetAddressSpace;
    let res: Response;
    try {
      res = await fetch(req.url, init);
    } catch (e) {
      if (req.signal?.aborted) throw e;
      if (overBrowserTor) throw new Error(`Request through the browser's Tor failed: ${(e as Error).message} (the node must allow cross-origin requests)`);
      throw new Error(explainDirectFailure(req.url, e));
    }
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
