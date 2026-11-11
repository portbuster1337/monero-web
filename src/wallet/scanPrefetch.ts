// Faster blockchain scans over Tor.
//
// wallet2 asks its node for block hashes (/gethashes.bin) and blocks
// (/getblocks.bin) strictly one request at a time, and over Tor every round
// trip is slow. Its next request is predictable, though: it continues from a
// known block of the previous answer. The prefetcher asks the same node for
// the next few batches in parallel while wallet2 is busy, and hands wallet2
// the answer when it asks.
//
// Safety: wallet2 only ever receives its node's genuine answers to
// equivalent requests. A prefetched answer is used only if the request it was
// made with asks exactly what wallet2 asks: the same starting block and the
// same options, except at most BLOCKS_BATCH blocks (nodes may always send
// fewer). The answer itself proves the starting block is on the node's chain.
// Anything else (a reorg, another node, an error, a slow answer) just sends
// wallet2's own request. The node sees the block ranges it would see anyway.

import { T, decode, decodeShallow, encode, getBlob, getNum, getString, arrayLength, withFields, type Section } from '../net/epee.ts';
import type { RawResponse } from '../net/tor.ts';

export interface PrefetchIO {
  /** POST a binary RPC request to the node. `slot` 1 may use a second Tor circuit. */
  post(origin: string, path: string, body: Uint8Array, slot: number): Promise<RawResponse>;
  /** Hash of the main-chain block at a height (JSON-RPC on_getblockhash). */
  blockHash(origin: string, height: number): Promise<Uint8Array>;
}

type Kind = 'hashes' | 'blocks';

/** hashes per /gethashes.bin answer (BLOCKS_IDS_SYNCHRONIZING_DEFAULT_COUNT) */
export const HASH_BATCH = 10000;
/**
 * Blocks per prefetched /getblocks.bin answer (a few MB on mainnet). wallet2's
 * own requests get up to 1000 blocks or 20000 transactions (~11 MB); smaller
 * batches let several be in flight while wallet2 processes the last one.
 */
export const BLOCKS_BATCH = 200;
/** wallet2 pulls this many hash batches per refresh call (MAX_HASH_PULLS_PER_REFRESH) */
const HASH_PULLS_PER_REFRESH = 3;
const AHEAD: Record<Kind, number> = { hashes: 4, blocks: 4 };
const PATH: Record<Kind, string> = { hashes: '/gethashes.bin', blocks: '/getblocks.bin' };
/** prefetched answers nobody asked for are dropped after this */
const STALE_MS = 3 * 60_000;
/** don't wait longer than this for a prefetch that is still running */
const WAIT_MS = 60_000;
/**
 * Prefetch requests in flight at once. monerod accepts only 3 RPC connections
 * per public IP by default (a clearnet node sees one Tor exit): wallet2's own
 * request plus 2 prefetches stay within that. An onion node sees all
 * connections come from its local Tor, which gets 25.
 */
function parallel(origin: string): number {
  return /\.onion(:\d+)?$/.test(origin) ? 3 : 2;
}

/** wallet2 rounds its chain history down to this during its first refresh (FIRST_REFRESH_GRANULARITY) */
const GRANULARITY = 1024;

/**
 * Where wallet2's next request starts after an answer ending at `end`.
 * Blocks: from the last block (pull_and_parse_next_blocks). Hashes: within a
 * refresh call from the 3rd-last hash (fast_refresh); the first pull of the
 * next refresh call from the last hash it stored, rounded down to
 * GRANULARITY until its first refresh is done.
 */
function nextStart(kind: Kind, end: number, pull: number, granular: boolean): number {
  if (kind === 'blocks') return end - 1;
  if (pull > 0 && pull < HASH_PULLS_PER_REFRESH) return end - 3;
  return granular ? Math.floor(end / GRANULARITY) * GRANULARITY - 1 : end - 1;
}

interface Ahead {
  /** requestKey() of the request sent for this batch (null if it could not be made) */
  key: Promise<string | null>;
  res: Promise<RawResponse | null>;
  at: number;
}

interface LastAnswer {
  start: number;
  n: number;
  /** hash batches only: the answer's hashes */
  hashes?: Uint8Array;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function hex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function parseHex32(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || !/^[0-9a-f]{64}$/i.test(s)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const u64 = (v: number) => ({ type: T.U64, value: BigInt(v) });

/**
 * The request for the batch that continues from block `top`: wallet2's own
 * request with a chain history of just that block (plus genesis, which the
 * node requires), without pool data, and for blocks at most BLOCKS_BATCH.
 */
export function batchRequest(kind: Kind, template: Section, top: Uint8Array, genesis: Uint8Array): Section {
  const ids = sameBytes(top, genesis) ? genesis : concat(top, genesis);
  let req = withFields(template, { block_ids: { type: T.STR, value: ids }, start_height: u64(0) });
  if (kind === 'blocks') req = withFields(req, { requested_info: { type: T.U8, value: 0 }, pool_info_since: u64(0), max_block_count: u64(BLOCKS_BATCH) });
  return req;
}

/**
 * Fields left out of the comparison: the ones a batch request sets itself,
 * and `client`, wallet2's per-request RPC-payment signature, which nodes
 * ignore unless they charge for RPC (then a reused one is refused, the
 * prefetch fails, and wallet2's own request is sent).
 */
const BATCH_FIELDS = new Set(['block_ids', 'start_height', 'requested_info', 'pool_info_since', 'max_block_count', 'client']);

/**
 * What a request asks for apart from those fields: a starting block and
 * options. The node answers two requests with the same key with the same
 * blocks.
 */
export function requestKey(top: Uint8Array, req: Section): string {
  const rest = [...req].filter(([k]) => !BATCH_FIELDS.has(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${hex(top)}|${hex(encode(new Map(rest)))}`;
}

function answerSize(kind: Kind, r: Section): number {
  return kind === 'hashes' ? (getBlob(r, 'm_block_ids')?.length ?? 0) / 32 : arrayLength(r, 'blocks') ?? 0;
}

export class ScanPrefetcher {
  #io: PrefetchIO;
  #ahead: Record<Kind, Map<number, Ahead>> = { hashes: new Map(), blocks: new Map() };
  #last: Partial<Record<Kind, LastAnswer>> = {};
  /** which pull of its refresh call wallet2's last hash request was (1-based, 0 = unknown) */
  #hashPull = 0;
  /** whether wallet2 still rounds its first pull of a refresh call (see nextStart) */
  #granular = true;
  #origin = '';
  #template: Partial<Record<Kind, Section>> = {};
  #genesis: Uint8Array | null = null;
  /** wallet2 fetches hashes (not blocks) only up to its restore height */
  #hashesUntil = 0;
  /** block prefetching is on hold until a node has shown it honours max_block_count */
  #blocksProven = false;
  #blocksOff = false;
  #closed = false;
  #running = 0;
  #queue: (() => void)[] = [];
  readonly stats = { hits: 0, misses: 0, prefetched: 0 };

  /** optional trace of what is planned and matched */
  debug: ((msg: string) => void) | null = null;

  constructor(io: PrefetchIO) {
    this.#io = io;
  }

  setHashTarget(height: number): void {
    this.#hashesUntil = Math.max(0, Math.floor(height));
  }

  close(): void {
    this.#closed = true;
    this.#reset();
  }

  /** run fn when one of the PARALLEL slots is free */
  async #slot<R>(fn: () => Promise<R>): Promise<R> {
    if (this.#running >= parallel(this.#origin)) await new Promise<void>((r) => this.#queue.push(r));
    this.#running++;
    try {
      return await fn();
    } finally {
      this.#running--;
      this.#queue.shift()?.();
    }
  }

  #reset() {
    this.#ahead.hashes.clear();
    this.#ahead.blocks.clear();
    this.#last = {};
    this.#template = {};
    this.#hashPull = 0;
  }

  /** Handle one of wallet2's requests; `forward()` sends it to the node as is. */
  async request(url: string, body: Uint8Array | string | undefined, forward: () => Promise<RawResponse>): Promise<RawResponse> {
    const u = new URL(url);
    const kind: Kind | null = u.pathname === PATH.hashes ? 'hashes' : u.pathname === PATH.blocks ? 'blocks' : null;
    if (!kind || !(body instanceof Uint8Array) || this.#closed) return forward();
    let req: Section;
    try {
      req = decode(body);
    } catch {
      return forward();
    }
    const ids = getBlob(req, 'block_ids');
    const info = getNum(req, 'requested_info') ?? 0;
    if (!ids || ids.length < 32 || ids.length % 32 || (getNum(req, 'start_height') ?? 0) !== 0 || req.get('block_ids_exclusive')?.value || info > 1) return forward();
    if (u.origin !== this.#origin) {
      this.#reset(); // another node: nothing prefetched applies
      this.#origin = u.origin;
    }
    const top = ids.subarray(0, 32);
    const genesis = ids.slice(ids.length - 32);
    if (this.#genesis && !sameBytes(genesis, this.#genesis)) this.#reset();
    this.#genesis = genesis;
    this.#template[kind] = req;
    if (kind === 'hashes') this.#hashPull = this.#whichPull(top);

    let res: RawResponse | null = null;
    // requests that want pool data (the first of each wallet2 refresh) always go out as they are
    if (info === 0) {
      const key = requestKey(top, req);
      const timeout = new Promise<null>((r) => setTimeout(() => r(null), WAIT_MS));
      for (const height of this.#candidates(kind)) {
        const entry = this.#ahead[kind].get(height);
        const got = entry && (await Promise.race([entry.key, timeout]));
        this.debug?.(`${kind} lookup ${height}: ${entry ? (got === key ? 'key match' : `key differs (${String(got).slice(60)} vs ${key.slice(60)})`) : 'none'} [have ${[...this.#ahead[kind].keys()].join(',')}]`);
        if (!entry || got !== key) continue;
        this.#ahead[kind].delete(height);
        res = await Promise.race([entry.res, timeout]);
        break;
      }
    }
    if (res) this.stats.hits++;
    else {
      this.stats.misses++;
      this.#ahead[kind].clear(); // planned on a grid wallet2 has left
      res = await forward();
    }
    this.#plan(kind, res);
    return res;
  }

  /** Recognise a hash request as the first of a refresh call or a continuation. */
  #whichPull(top: Uint8Array): number {
    const last = this.#last.hashes;
    if (!last?.hashes) return 1;
    const end = last.start + last.n;
    const is = (height: number) => {
      const i = height - last.start;
      return i >= 0 && i < last.n && sameBytes(top, last.hashes!.subarray(i * 32, i * 32 + 32));
    };
    if (is(end - 3)) return this.#hashPull > 0 && this.#hashPull < HASH_PULLS_PER_REFRESH ? this.#hashPull + 1 : 2;
    if (is(nextStart('hashes', end, 0, true))) {
      this.#granular = true;
      return 1;
    }
    if (is(end - 1)) {
      this.#granular = false;
      return 1;
    }
    return 0;
  }

  /** Heights wallet2's next request may start from (the key match picks the right one). */
  #candidates(kind: Kind): number[] {
    const last = this.#last[kind];
    if (!last) return [];
    const end = last.start + last.n;
    return kind === 'blocks' ? [end - 1] : [...new Set([end - 3, nextStart(kind, end, 0, true), end - 1])];
  }

  /** After an answer went to wallet2: keep the next few batches in flight. */
  #plan(kind: Kind, res: RawResponse) {
    if (this.#closed || res.status !== 200) return;
    let r: Section;
    try {
      r = decodeShallow(res.body);
    } catch {
      return;
    }
    if (getString(r, 'status') !== 'OK') return;
    const start = getNum(r, 'start_height');
    const tip = getNum(r, 'current_height');
    const n = answerSize(kind, r);
    if (start === undefined || tip === undefined || !Number.isInteger(n) || n < 3) return;
    const hashes = kind === 'hashes' ? getBlob(r, 'm_block_ids')!.slice() : undefined;
    this.#last[kind] = { start, n, hashes };
    const ahead = this.#ahead[kind];
    const now = Date.now();
    for (const [height, e] of ahead) if (height < start + n - 3 || now - e.at > STALE_MS) ahead.delete(height);
    // a short answer means wallet2 has reached the node's tip
    if (kind === 'hashes' ? n < HASH_BATCH : this.#blocksOff || n < BLOCKS_BATCH) return;

    // the path wallet2 will take: one height per future request
    const plan: number[] = [];
    if (kind === 'hashes' && !this.#hashPull) {
      plan.push(start + n - 3, nextStart(kind, start + n, 0, this.#granular)); // not sure which pull this was: cover both
    } else {
      let pull = this.#hashPull;
      let end = start + n;
      const depth = kind === 'blocks' && !this.#blocksProven ? 1 : AHEAD[kind];
      for (let k = 0; k < depth; k++) {
        const height = nextStart(kind, end, pull, this.#granular);
        plan.push(height);
        pull = pull >= HASH_PULLS_PER_REFRESH ? 1 : pull + 1;
        end = height + (kind === 'hashes' ? HASH_BATCH : BLOCKS_BATCH);
      }
    }
    this.debug?.(`${kind} answer ${start}+${n} (pull ${this.#hashPull}) -> plan ${plan.join(',')}`);
    plan.forEach((height, k) => {
      if (height + 3 >= tip || ahead.has(height)) return;
      if (kind === 'hashes' && this.#hashesUntil && height >= this.#hashesUntil) return;
      // the next batch's starting hash is in this answer already
      const i = height - start;
      const known = hashes && i >= 0 && i < n ? hashes.slice(i * 32, i * 32 + 32) : null;
      ahead.set(height, this.#fetch(kind, height, known, k % 2));
    });
  }

  #fetch(kind: Kind, height: number, knownHash: Uint8Array | null, slot: number): Ahead {
    const origin = this.#origin;
    const template = this.#template[kind]!;
    const genesis = this.#genesis!;
    const hash = (knownHash ? Promise.resolve(knownHash) : this.#slot(() => this.#io.blockHash(origin, height)))
      .then((h) => (h.length === 32 && !this.#closed && origin === this.#origin ? h : null))
      .catch(() => null);
    const res = hash.then(async (h) => {
      if (!h) return null;
      this.stats.prefetched++;
      const out = await this.#slot(() => (this.#closed ? Promise.reject(new Error('closed')) : this.#io.post(origin, PATH[kind], encode(batchRequest(kind, template, h, genesis)), slot)));
      if (out.status !== 200) return null;
      const r = decodeShallow(out.body);
      this.debug?.(`${kind} prefetched ${height}: status ${getString(r, 'status')} start ${getNum(r, 'start_height')} n ${answerSize(kind, r)}`);
      // the answer starting at this height proves the block is on the node's chain
      if (getString(r, 'status') !== 'OK' || getNum(r, 'start_height') !== height) return null;
      if (kind === 'blocks') {
        if (answerSize(kind, r) > BLOCKS_BATCH) {
          this.#blocksOff = true; // max_block_count ignored: batches would never line up
          return null;
        }
        this.#blocksProven = true;
      }
      return out;
    }).catch(() => null);
    return { key: hash.then((h) => (h ? requestKey(h, template) : null)), res, at: Date.now() };
  }
}
