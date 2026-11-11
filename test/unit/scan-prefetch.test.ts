import test from 'node:test';
import assert from 'node:assert/strict';
import { T, decode, encode, getBlob, getNum, type Section } from '../../src/net/epee.ts';
import { ScanPrefetcher, HASH_BATCH, BLOCKS_BATCH, type PrefetchIO } from '../../src/wallet/scanPrefetch.ts';
import type { RawResponse } from '../../src/net/tor.ts';

const u64 = (v: number) => ({ type: T.U64, value: BigInt(v) });
const str = (b: Uint8Array | string) => ({ type: T.STR, value: typeof b === 'string' ? new TextEncoder().encode(b) : b });

function hashOf(height: number, fork = 0): Uint8Array {
  const h = new Uint8Array(32);
  new DataView(h.buffer).setUint32(0, height);
  h[31] = fork + 1;
  return h;
}

function cat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const ok = (sec: Section): RawResponse => ({ status: 200, statusText: 'OK', headers: {}, body: encode(sec) });

/** A node that answers /gethashes.bin and /getblocks.bin like monerod does. */
class FakeNode {
  chain: Uint8Array[] = [];
  requests: string[] = [];
  delayMs = 0;
  constructor(height: number) {
    for (let h = 0; h < height; h++) this.chain.push(hashOf(h));
  }
  #heightOf(id: Uint8Array): number {
    return this.chain.findIndex((h) => h.every((x, i) => x === id[i]));
  }
  async handle(path: string, body: Uint8Array, who: string): Promise<RawResponse> {
    this.requests.push(`${who} ${path}`);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const req = decode(body);
    const ids = getBlob(req, 'block_ids')!;
    assert.deepEqual(ids.subarray(ids.length - 32), this.chain[0], 'chain history must end in genesis');
    let split = -1;
    for (let i = 0; i < ids.length && split < 0; i += 32) split = this.#heightOf(ids.subarray(i, i + 32));
    const tip = this.chain.length;
    if (path === '/gethashes.bin') {
      const hashes = this.chain.slice(split, split + HASH_BATCH);
      return ok(new Map<string, any>([['status', str('OK')], ['m_block_ids', str(cat(hashes))], ['start_height', u64(split)], ['current_height', u64(tip)]]));
    }
    const max = getNum(req, 'max_block_count') || 1000;
    const blocks = [];
    for (let h = split; h < Math.min(tip, split + max); h++) blocks.push(new Map([['block', str(cat([hashOf(h), this.chain[h]]))]]));
    return ok(new Map<string, any>([['status', str('OK')], ['blocks', { type: T.OBJ | 0x80, value: blocks }], ['start_height', u64(split)], ['current_height', u64(tip)], ['pool_info_extent', { type: T.U8, value: getNum(req, 'requested_info') ? 1 : 0 }]]));
  }
}

function harness(node: FakeNode, enabled = true) {
  const io: PrefetchIO = {
    post: (_o, path, body) => node.handle(path, body, 'prefetch'),
    blockHash: async (_o, height) => {
      node.requests.push('prefetch hash');
      if (node.delayMs) await new Promise((r) => setTimeout(r, node.delayMs));
      return node.chain[height];
    },
  };
  const pf = new ScanPrefetcher(io);
  if (!enabled) pf.close();
  const call = (path: string, body: Uint8Array) => pf.request(`http://node.onion:18089${path}`, body, () => node.handle(path, body, 'wallet'));
  return { pf, call };
}

/**
 * wallet2's hash download: fast_refresh continues from the 3rd-last hash of
 * an answer; after 3 pulls the refresh call returns and the next one starts
 * from the last stored hash.
 */
async function downloadHashes(call: (p: string, b: Uint8Array) => Promise<RawResponse>, genesis: Uint8Array, stop: number): Promise<Uint8Array[]> {
  const got: Uint8Array[] = [genesis];
  let history = [genesis];
  let pulls = 0;
  for (;;) {
    if (pulls === 3) {
      // a new refresh call: during the first refresh wallet2 rounds its chain
      // history down to a multiple of 1024 (FIRST_REFRESH_GRANULARITY)
      pulls = 0;
      history = [got[Math.floor(got.length / 1024) * 1024 - 1], genesis];
    }
    pulls++;
    const req: Section = new Map<string, any>([['client', str('')], ['block_ids', str(cat(history))], ['start_height', u64(0)]]);
    const r = decode((await call('/gethashes.bin', encode(req))).body);
    const start = getNum(r, 'start_height')!;
    const blob = getBlob(r, 'm_block_ids')!;
    const hashes = Array.from({ length: blob.length / 32 }, (_, i) => blob.slice(i * 32, i * 32 + 32));
    hashes.forEach((h, i) => {
      if (start + i < got.length) assert.deepEqual(h, got[start + i], 'overlap must match');
      else got.push(h);
    });
    if (hashes.length <= 3 || got.length >= stop) return got;
    const n = hashes.length;
    history = [hashes[n - 3], hashes[n - 2], hashes[n - 1], genesis];
  }
}

/** wallet2's block scan (refresh): first pull asks for pool data, then continues from the last block. */
async function scanBlocks(call: (p: string, b: Uint8Array) => Promise<RawResponse>, chain: Uint8Array[], from: number): Promise<number[]> {
  const heights: number[] = [];
  let top = chain[from];
  let first = true;
  for (;;) {
    const req: Section = new Map<string, any>([
      ['client', str('')], ['requested_info', { type: T.U8, value: first ? 1 : 0 }], ['block_ids', str(cat([top, chain[0]]))],
      ['start_height', u64(0)], ['prune', { type: T.BOOL, value: true }], ['no_miner_tx', { type: T.BOOL, value: false }], ['pool_info_since', u64(first ? 0 : 1234)],
    ]);
    first = false;
    const r = decode((await call('/getblocks.bin', encode(req))).body);
    const start = getNum(r, 'start_height')!;
    const blocks = (r.get('blocks')!.value as Section[]).map((b) => getBlob(b, 'block')!);
    blocks.forEach((b, i) => {
      const h = new DataView(b.buffer, b.byteOffset).getUint32(0);
      assert.equal(h, start + i, 'blocks must be consecutive');
      if (!heights.includes(h)) heights.push(h);
    });
    if (blocks.length <= 1) return heights;
    top = blocks[blocks.length - 1].slice(32);
  }
}

test('epee: decode/encode round trip of a wallet2 request', () => {
  const req: Section = new Map<string, any>([
    ['client', str('')], ['requested_info', { type: T.U8, value: 1 }], ['block_ids', str(cat([hashOf(5), hashOf(0)]))],
    ['start_height', u64(0)], ['prune', { type: T.BOOL, value: true }], ['pool_info_since', u64(2 ** 40)],
    ['nested', { type: T.OBJ | 0x80, value: [new Map([['indices', { type: T.U64 | 0x80, value: [1n, 2n, 2n ** 60n] }]])] }],
  ]);
  const bytes = encode(req);
  assert.deepEqual(Array.from(bytes.subarray(0, 9)), [0x01, 0x11, 0x01, 0x01, 0x01, 0x01, 0x02, 0x01, 0x01]);
  const back = decode(bytes);
  assert.deepEqual(encode(back), bytes);
  assert.equal(getNum(back, 'pool_info_since'), 2 ** 40);
  assert.deepEqual(getBlob(back, 'block_ids'), cat([hashOf(5), hashOf(0)]));
  assert.throws(() => decode(bytes.subarray(0, bytes.length - 1)), /truncated/);
});

test('prefetch: hash download gets the same hashes with fewer wallet round trips', async () => {
  const node = new FakeNode(HASH_BATCH * 6 + 1234);
  const { pf, call } = harness(node);
  pf.setHashTarget(node.chain.length - 10);
  const got = await downloadHashes(call, node.chain[0], node.chain.length - 10);
  assert.deepEqual(got, node.chain.slice(0, got.length));
  assert.ok(got.length >= node.chain.length - 10);
  const pulls = Math.ceil((node.chain.length - 10) / (HASH_BATCH - 3));
  assert.ok(pf.stats.hits >= pulls - 2, `prefetched answers used: ${JSON.stringify(pf.stats)} of ${pulls} pulls`);
  // every request wallet2 made either came from a prefetch or went to the node
  assert.ok(node.requests.filter((r) => r.startsWith('wallet')).length <= pulls - pf.stats.hits + 1);
});

test('prefetch: block scan gets every block once, in order, in batches the node really sent', async () => {
  const node = new FakeNode(6000);
  const { pf, call } = harness(node);
  const heights = await scanBlocks(call, node.chain, 1000);
  assert.deepEqual(heights, Array.from({ length: 5000 }, (_, i) => 1000 + i));
  // after wallet2's first (big) batch, its requests are answered from prefetches
  assert.ok(pf.stats.hits >= 15, JSON.stringify(pf.stats));
  const own = node.requests.filter((r) => r === 'wallet /getblocks.bin').length;
  assert.ok(own <= 4, `wallet2's own block requests that went to the node: ${own}`);
});

test('prefetch: nodes that ignore max_block_count get no block prefetching', async () => {
  const node = new FakeNode(4000);
  const handle = node.handle.bind(node);
  // an old node: always answers up to 1000 blocks
  node.handle = (path, body, who) => {
    const req = decode(body);
    if (path === '/getblocks.bin') req.delete('max_block_count');
    return handle(path, encode(req), who);
  };
  const { pf, call } = harness(node);
  const heights = await scanBlocks(call, node.chain, 500);
  assert.deepEqual(heights, Array.from({ length: 3500 }, (_, i) => 500 + i));
  assert.equal(pf.stats.hits, 0);
  assert.ok(pf.stats.prefetched <= 1, `stopped after the first prefetch showed it: ${JSON.stringify(pf.stats)}`);
});

test('prefetch: an answer is only used for the exact same request', async () => {
  const node = new FakeNode(3000);
  const { pf, call } = harness(node);
  const blocksReq = (top: Uint8Array, prune = true) => encode(new Map<string, any>([
    ['requested_info', { type: T.U8, value: 0 }], ['block_ids', str(cat([top, node.chain[0]]))], ['start_height', u64(0)], ['prune', { type: T.BOOL, value: prune }],
  ]));
  const startOf = (res: RawResponse) => getNum(decode(res.body), 'start_height');
  // wallet2's first request: the prefetcher lines up the batch from block 1099
  await call('/getblocks.bin', blocksReq(node.chain[1000]));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(pf.stats.prefetched >= 1);

  // a wallet on another fork asks from a different block 1099: never the prefetched answer
  const fork = hashOf(1099, 5);
  const before = { ...pf.stats };
  const res = await call('/getblocks.bin', blocksReq(fork));
  assert.equal(pf.stats.hits, before.hits);
  assert.equal(startOf(res), 0, 'the node answered this request itself (unknown block: from genesis)');

  // same block but other options: not the prefetched answer either
  await call('/getblocks.bin', blocksReq(node.chain[1000]));
  await new Promise((r) => setTimeout(r, 20));
  const hits = pf.stats.hits;
  const res2 = await call('/getblocks.bin', blocksReq(node.chain[1099], false));
  assert.equal(pf.stats.hits, hits);
  assert.equal(startOf(res2), 1099);

  // a request from another node never gets this node's answers
  const other = await pf.request('http://other.onion:18089/getblocks.bin', blocksReq(node.chain[1099]), () => node.handle('/getblocks.bin', blocksReq(node.chain[1099]), 'wallet'));
  assert.equal(pf.stats.hits, hits);
  assert.equal(startOf(other), 1099);
});

test('prefetch: other endpoints and non-plain requests pass through untouched', async () => {
  const seen: string[] = [];
  const pf = new ScanPrefetcher({ post: async () => { throw new Error('no'); }, blockHash: async () => { throw new Error('no'); } });
  const fwd = (tag: string) => async () => {
    seen.push(tag);
    return ok(new Map([['status', str('OK')]]));
  };
  await pf.request('http://n.onion/json_rpc', '{"method":"get_info"}', fwd('json'));
  await pf.request('http://n.onion/getblocks.bin', encode(new Map<string, any>([['block_ids', str(cat([hashOf(1), hashOf(0)]))], ['start_height', u64(77)]])), fwd('explicit height'));
  await pf.request('http://n.onion/getblocks.bin', new Uint8Array([1, 2, 3]), fwd('garbage'));
  assert.deepEqual(seen, ['json', 'explicit height', 'garbage']);
});
