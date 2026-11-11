import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoneroFailNodes, rankNodes, verifyChain, type ProbeResult } from '../../src/monero/nodes.ts';
import type { NetRouter } from '../../src/net/router.ts';

const onion = (c: string) => `http://${c.repeat(56)}.onion:18089`;

test('monero.fail entries: keep usable nodes for the right network only', () => {
  const raw = [
    { url: onion('a'), crypto: 'monero', nettype: 'mainnet', available: true, is_i2p: false, last_height: 100 },
    { url: 'https://node.example.com', crypto: 'monero', nettype: 'mainnet', available: true, last_height: 100 },
    { url: 'http://192.168.1.4:18081', crypto: 'monero', nettype: 'mainnet', available: true },
    { url: 'http://x.b32.i2p:18081', crypto: 'monero', nettype: 'mainnet', available: true, is_i2p: true },
    { url: onion('b'), crypto: 'monero', nettype: 'stagenet', available: true },
    { url: onion('c'), crypto: 'wownero', nettype: 'mainnet', available: true },
    { url: onion('d'), crypto: 'monero', nettype: 'mainnet', available: false },
    { url: onion('a'), crypto: 'monero', nettype: 'mainnet', available: true },
    { url: 'not a url', crypto: 'monero', nettype: 'mainnet' },
  ];
  const nodes = parseMoneroFailNodes(raw, 'mainnet');
  assert.deepEqual(nodes.map((n) => n.url), [onion('a'), 'https://node.example.com']);
});

test('ranking: onion first, stale nodes dropped, clearnet optional', () => {
  const nodes = [
    { url: 'http://h.example:18089', kind: 'clearnet' as const, source: 'monero.fail' as const, lastHeight: 1000 },
    { url: 'https://s.example', kind: 'clearnet' as const, source: 'monero.fail' as const, lastHeight: 1000 },
    { url: onion('a'), kind: 'onion' as const, source: 'monero.fail' as const, lastHeight: 1000 },
    { url: onion('b'), kind: 'onion' as const, source: 'monero.fail' as const, lastHeight: 500 },
  ];
  const ranked = rankNodes(nodes).map((n) => n.url);
  assert.deepEqual(ranked, [onion('a'), 'https://s.example', 'http://h.example:18089']);
  assert.deepEqual(rankNodes(nodes, { allowClearnet: false }).map((n) => n.url), [onion('a')]);
});

/** A fake router whose nodes answer get_block_header_by_height from a table. */
function fakeRouter(hashes: Record<string, string | null>): NetRouter {
  return {
    async request(req: { url: string; body?: string | Uint8Array }) {
      const origin = new URL(req.url).origin;
      const h = hashes[origin];
      if (h === null) throw new Error('unreachable');
      const { params } = JSON.parse(String(req.body));
      const body = JSON.stringify({ result: { block_header: { hash: h, height: params.height } } });
      return { status: 200, statusText: 'OK', headers: {}, body: new TextEncoder().encode(body), via: 'tor' };
    },
  } as unknown as NetRouter;
}

const probe = (url: string, height: number): ProbeResult => ({
  url, ok: true,
  info: { height, topBlockHash: '', nettype: 'mainnet', synchronized: true, status: 'OK', restricted: true, untrusted: false, busySyncing: false, targetHeight: 0, version: '', txPoolSize: 0, latencyMs: 1 },
});

const H = (c: string) => c.repeat(64);

test('verifyChain: agreeing witnesses verify the node', async () => {
  const [p, a, b] = [onion('p'), onion('a'), onion('b')];
  const r = fakeRouter({ [p]: H('1'), [a]: H('1'), [b]: H('1') });
  const v = await verifyChain(r, probe(p, 100), [probe(a, 101), probe(b, 100)]);
  assert.equal(v.ok, true);
  assert.equal(v.height, 98, 'compares a couple of blocks below the lowest tip');
  assert.equal(v.agree.length, 2);
});

test('verifyChain: a node on a fake chain is rejected', async () => {
  const [p, a, b] = [onion('p'), onion('a'), onion('b')];
  const r = fakeRouter({ [p]: H('f'), [a]: H('1'), [b]: H('1') });
  const v = await verifyChain(r, probe(p, 100), [probe(a, 100), probe(b, 100)]);
  assert.equal(v.ok, false);
  assert.equal(v.disagree.length, 2);
  assert.match(v.reason, /disagrees/);
});

test('verifyChain: a stale node is rejected; unreachable witnesses do not count', async () => {
  const [p, a, b] = [onion('p'), onion('a'), onion('b')];
  const stale = await verifyChain(fakeRouter({ [p]: H('1'), [a]: H('1'), [b]: H('1') }), probe(p, 100), [probe(a, 200), probe(b, 200)]);
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /behind/);
  const lonely = await verifyChain(fakeRouter({ [p]: H('1'), [a]: null }), probe(p, 100), [probe(a, 100)]);
  assert.equal(lonely.ok, false);
  assert.deepEqual(lonely.unreachable, [a]);
});

test('verifyChain: can check the exact block of an incoming payment', async () => {
  const [p, a] = [onion('p'), onion('a')];
  const asked: number[] = [];
  const r = {
    async request(req: { url: string; body?: string }) {
      const { params } = JSON.parse(String(req.body));
      asked.push(params.height);
      // the node invented a block at height 90 (where the "payment" is); later blocks agree
      const fake = new URL(req.url).origin === p && params.height === 90;
      const body = JSON.stringify({ result: { block_header: { hash: fake ? H('f') : H('1'), height: params.height } } });
      return { status: 200, statusText: 'OK', headers: {}, body: new TextEncoder().encode(body), via: 'tor' };
    },
  } as unknown as NetRouter;
  const atTip = await verifyChain(r, probe(p, 100), [probe(a, 100)]);
  assert.equal(atTip.ok, true);
  const atPayment = await verifyChain(r, probe(p, 100), [probe(a, 100)], 90);
  assert.equal(atPayment.height, 90);
  assert.equal(atPayment.ok, false, 'fake payment block detected');
  assert.ok(asked.includes(90));
  const tooHigh = await verifyChain(r, probe(p, 100), [probe(a, 100)], 500);
  assert.equal(tooHigh.height, 98, 'falls back to near the tip when the block is not everywhere yet');
});

test('browser-Tor mode only uses nodes that allow cross-origin requests', () => {
  const raw = [
    { url: onion('a'), crypto: 'monero', nettype: 'mainnet', available: true, web_compatible: false, last_height: 10 },
    { url: 'https://cors.example', crypto: 'monero', nettype: 'mainnet', available: true, web_compatible: true, last_height: 10 },
    { url: 'https://nocors.example', crypto: 'monero', nettype: 'mainnet', available: true, web_compatible: false, last_height: 10 },
  ];
  const nodes = parseMoneroFailNodes(raw, 'mainnet');
  assert.deepEqual(nodes.map((n) => n.cors), [false, true, false]);
  assert.deepEqual(rankNodes(nodes, { corsOnly: true }).map((n) => n.url), ['https://cors.example']);
  assert.equal(rankNodes(nodes).length, 3);
});
