// How long a transaction will wait for a block, from the node's transaction
// pool. Miners fill a block, highest fee per byte first, up to the "full
// reward zone" (half the block weight limit); a transaction paying F per
// byte waits behind every pool transaction paying at least F. Same rules as
// wallet2::estimate_backlog.

export interface BacklogEntry {
  weight: number;
  fee: bigint;
}

export interface NetworkLoad {
  /** per-byte fee of wallet2's priorities 1..4 (low, normal, elevated, priority) */
  tiers: bigint[];
  backlog: BacklogEntry[];
  /** bytes of transactions a block takes without penalty */
  zone: number;
}

/** average Monero block time */
export const BLOCK_MINUTES = 2;

/**
 * Parse a get_txpool_backlog JSON-RPC answer. monerod sends the backlog as a
 * binary blob inside a JSON string (24 bytes per transaction: weight, fee,
 * time in pool, little-endian), with JSON escapes for some bytes and raw bytes
 * otherwise, so this works on the raw response bytes.
 */
export function parseBacklog(body: Uint8Array): BacklogEntry[] {
  const key = new TextEncoder().encode('"backlog"');
  let i = indexOf(body, key);
  if (i < 0) {
    // no transactions: monerod may leave the field out
    if (indexOf(body, new TextEncoder().encode('"status"')) >= 0) return [];
    throw new Error('get_txpool_backlog: malformed response');
  }
  i += key.length;
  while (i < body.length && (body[i] === 0x20 || body[i] === 0x3a || body[i] === 0x0a || body[i] === 0x0d || body[i] === 0x09)) i++;
  if (body[i] !== 0x22) throw new Error('get_txpool_backlog: malformed response');
  i++;
  const bytes: number[] = [];
  const ESC: Record<number, number> = { 0x62: 8, 0x66: 12, 0x6e: 10, 0x72: 13, 0x74: 9, 0x22: 0x22, 0x5c: 0x5c, 0x2f: 0x2f };
  for (;; i++) {
    if (i >= body.length) throw new Error('get_txpool_backlog: truncated response');
    const c = body[i];
    if (c === 0x22) break;
    if (c !== 0x5c) {
      bytes.push(c);
      continue;
    }
    const e = body[++i];
    if (e === 0x75) {
      const code = parseInt(new TextDecoder().decode(body.subarray(i + 1, i + 5)), 16);
      if (!(code >= 0 && code < 256)) throw new Error('get_txpool_backlog: bad escape');
      bytes.push(code);
      i += 4;
    } else if (e in ESC) bytes.push(ESC[e]);
    else throw new Error('get_txpool_backlog: bad escape');
  }
  if (bytes.length % 24) throw new Error('get_txpool_backlog: bad backlog size');
  const dv = new DataView(Uint8Array.from(bytes).buffer);
  const out: BacklogEntry[] = [];
  for (let o = 0; o < bytes.length; o += 24) out.push({ weight: Number(dv.getBigUint64(o, true)), fee: dv.getBigUint64(o + 8, true) });
  return out;
}

function indexOf(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Blocks that will be mined before a transaction paying `feePerByte` gets in (0 = the next block). */
export function blocksAhead(load: NetworkLoad, feePerByte: bigint): number {
  if (load.zone <= 0) return 0;
  let ahead = 0;
  for (const t of load.backlog) {
    // fee/weight >= feePerByte, without rounding
    if (t.weight > 0 && t.fee >= feePerByte * BigInt(t.weight)) ahead += t.weight;
  }
  return Math.floor(ahead / load.zone);
}

/**
 * The cheapest priority (2..4) whose fee gets into the next block: what
 * "Fast" pays. Never below "normal", so it is at least as fast as "Standard"
 * (wallet2 picks low or normal for that).
 */
export function fastPriority(load: NetworkLoad): number {
  for (let p = 2; p <= 4; p++) {
    const tier = load.tiers[p - 1];
    if (tier !== undefined && blocksAhead(load, tier) === 0) return p;
  }
  return 4;
}

/** "the next block (about 2 min)" / "about 3 blocks (about 6 min)" */
export function describeWait(blocks: number): string {
  const n = blocks + 1;
  return n === 1 ? `the next block (about ${BLOCK_MINUTES} min)` : `about ${n} blocks (about ${n * BLOCK_MINUTES} min)`;
}
