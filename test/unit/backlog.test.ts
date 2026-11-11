import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBacklog, blocksAhead, fastPriority, describeWait, type NetworkLoad } from '../../src/monero/backlog.ts';

// a real get_txpool_backlog answer from a mainnet node (31 transactions)
const MAINNET_ANSWER = Buffer.from('ew0KICAiaWQiOiAiMCIsDQogICJqc29ucnBjIjogIjIuMCIsDQogICJyZXN1bHQiOiB7DQogICAgImJhY2tsb2ciOiAi/QUAAAAAAACg1dMBAAAAAAAAAAAAAAAATFxiAAAAAAAAgDGIAgAAAAAAAAAAAAAAAK1cYgAAAAAAAIAul1xuAAAAAAAAAAAAAAAATCAAAAAAAAAg6x0dAAAAAAAAAAAAAAAAqFxiAAAAAAAAABSRXG4AAAAAAAAAAAAAAACrXGIAAAAAAAAA9lIqAAAAAAAAAAAAAAAAq1xiAAAAAAAAgL2UXG4AAAAAAAAAAAAAAAD/BQAAAAAAAOBx1AEAAAAAAAAAAAAAAACsXGIAAAAAAAAA9pVcbgAAAAAAAAAAAAAAALNcYgAAAAAAAGCgpwIAAAAAAAAAAAAAAACxXGIAAAAAAAAgBKcCAAAAAAAAAAAAAAAApVxiAAAAAAAAgGqNXG4AAAAAAAAAAAAAAABDEAAAAAAAAIDJ2RMAAAAAAAAAAAAAAACpXGIAAAAAAAAgk6QCAAAAAAAAAAAAAAAASFxiAAAAAAAAAPmGAgAAAAAAAAAAAAAAAP8FAAAAAAAA4HHUAQAAAAAAAAAAAAAAAPwFAAAAAAAAgIfTAQAAAAAAAAAAAAAAAPkFAAAAAAAAIJ3SAQAAAAAAAAAAAAAAAKpcYgAAAAAAAACFk1xuAAAAAAAAAAAAAAAA+wUAAAAAAAAAljMdAAAAAAAAAAAAAAAAq1xiAAAAAAAAYFwvpQIAAAAAAAAAAAAAAACsXGIAAAAAAAAA9pVcbgAAAAAAAAAAAAAAAPsFAAAAAAAAYAPWAgAAAAAAAAAAAAAAAP0FAAAAAAAAoNXTAQAAAAAAAAAAAAAAAP0FAAAAAAAAoNXTAQAAAAAAAAAAAAAAAKlcYgAAAAAAAIBMklxuAAAAAAAAAAAAAAAAq1xiAAAAAAAAgL2UXG4AAAAAAAAAAAAAAAD+BQAAAAAAAMAj1AEAAAAAAAAAAAAAAACuXGIAAAAAAAAAZ5hcbgAAAAAAAAAAAAAAAK9cYgAAAAAAAICfmVxuAAAAAAAAAAAAAAAA+wUAAAAAAABgOdMBAAAAAAAAAAAAAAAAIiwNCiAgICAiY3JlZGl0cyI6IDAsDQogICAgInN0YXR1cyI6ICJPSyIsDQogICAgInRvcF9oYXNoIjogIiIsDQogICAgInVudHJ1c3RlZCI6IGZhbHNlDQogIH0NCn0=', 'base64');

test('backlog: parses monerod\'s binary-in-JSON answer', () => {
  const b = parseBacklog(new Uint8Array(MAINNET_ANSWER));
  assert.equal(b.length, 31);
  assert.equal(b.reduce((s, t) => s + t.weight, 0), 69047);
  const perByte = b.map((t) => t.fee / BigInt(t.weight));
  assert.equal(perByte.reduce((a, x) => (x < a ? x : a)), 20000n);
  assert.equal(perByte.reduce((a, x) => (x > a ? x : a)), 320000n);
});

test('backlog: JSON escapes inside the blob are decoded', () => {
  // bytes monerod escapes in JSON: 34 is ", 92 is \, 10 is newline, 47 is /, 0 and 1 are \u00XX
  const blob = [34, 0, 0, 0, 0, 0, 0, 0, 92, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 47, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const esc: Record<number, string> = { 34: '\\"', 92: '\\\\', 10: '\\n', 47: '\\/', 0: '\\u0000', 1: '\\u0001' };
  const body = '{"result":{"backlog": "' + blob.map((c) => esc[c] ?? String.fromCharCode(c)).join('') + '","status":"OK"}}';
  assert.deepEqual(parseBacklog(new TextEncoder().encode(body)), [{ weight: 34, fee: 92n }, { weight: 47, fee: 1n }]);
  assert.deepEqual(parseBacklog(new TextEncoder().encode('{"result":{"status":"OK"}}')), []);
  assert.throws(() => parseBacklog(new TextEncoder().encode('{"result":{"backlog": "abc","status":"OK"}}')), /size/);
});

const tiers = [20000n, 80000n, 320000n, 4000000n];

test('confirmation estimate: a quiet pool means the next block at any fee', () => {
  const load: NetworkLoad = { tiers, backlog: parseBacklog(new Uint8Array(MAINNET_ANSWER)), zone: 300000 };
  assert.equal(blocksAhead(load, 20000n), 0);
  assert.equal(fastPriority(load), 2, 'never below normal');
  assert.equal(describeWait(0), 'the next block (about 2 min)');
});

test('confirmation estimate: in a busy pool, "Fast" pays the cheapest fee that makes the next block', () => {
  // 900 kB waiting at the low fee, 200 kB at normal, a block takes 300 kB
  const backlog = [
    ...Array.from({ length: 600 }, () => ({ weight: 1500, fee: 1500n * 20000n })),
    ...Array.from({ length: 133 }, () => ({ weight: 1500, fee: 1500n * 80000n })),
  ];
  const load: NetworkLoad = { tiers, backlog, zone: 300000 };
  assert.equal(blocksAhead(load, 20000n), 3, 'low fee: waits behind 1.1 MB, 3 full blocks');
  assert.equal(blocksAhead(load, 80000n), 0, 'normal fee: only 200 kB ahead');
  assert.equal(fastPriority(load), 2);
  assert.equal(describeWait(blocksAhead(load, 20000n)), 'about 4 blocks (about 8 min)');
  // more paying "normal" than fits in a block: Fast steps up to "elevated"
  const busier: NetworkLoad = { tiers, backlog: [...backlog, ...Array.from({ length: 100 }, () => ({ weight: 1500, fee: 1500n * 80000n }))], zone: 300000 };
  assert.equal(blocksAhead(busier, 80000n), 1);
  assert.equal(fastPriority(busier), 3);
});
