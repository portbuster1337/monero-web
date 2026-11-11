import test from 'node:test';
import assert from 'node:assert/strict';
import { NetRouter, PolicyError, digestAuthHeader, explainDirectFailure } from '../../src/net/router.ts';
import { RelayPool, parseRelay, parseRelayList, relayShort, type RelayMember } from '../../src/net/relays.ts';
import { anySignal, timeoutSignal } from '../../src/net/signals.ts';
import { md5Hex } from '../../src/net/md5.ts';

const ONION = 'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089';
const GW = '152.236.3.22:12298:uEiCH0VdbhryzJcMtCfB0vLA4sOvHdQ4hq5w7CopcwU59bQ';

function router(extra: Partial<ConstructorParameters<typeof NetRouter>[0]> = {}) {
  return new NetRouter({ relays: [GW], localNodes: [], ...extra });
}

test('policy: onion and clearnet nodes only go through Tor', () => {
  const r = router();
  assert.deepEqual(r.route(ONION), { kind: 'onion', via: 'tor' });
  assert.deepEqual(r.route('https://node.example.com'), { kind: 'clearnet', via: 'tor' });
  assert.deepEqual(r.route('http://8.8.8.8:18081'), { kind: 'clearnet', via: 'tor' });
});

test('policy: local/LAN nodes need explicit approval, then go direct', () => {
  const r = router();
  assert.throws(() => r.route('http://127.0.0.1:18081'), PolicyError);
  assert.throws(() => r.route('http://192.168.1.10:18081'), PolicyError);
  r.configure({ localNodes: ['http://192.168.1.10:18081'] });
  assert.deepEqual(r.route('http://192.168.1.10:18081'), { kind: 'lan', via: 'local' });
  assert.throws(() => r.route('http://192.168.1.11:18081'), PolicyError, 'only the approved node');
  assert.throws(() => r.route('http://192.168.1.10:18082'), PolicyError, 'only the approved port');
});

test('policy: I2P is refused', () => {
  assert.throws(() => router().route('http://abcdefghijklmnop.b32.i2p:18081'), /I2P/);
});

test('blocked requests never reach a transport and are logged', async () => {
  const r = router();
  await assert.rejects(r.request({ url: 'http://10.0.0.1:18081/json_rpc', body: '{}' }), PolicyError);
  assert.equal(r.activity.at(-1)?.via, 'blocked');
});

test('no relay configured is a clear policy error, not a silent direct request', async () => {
  const r = router({ relays: [] });
  await assert.rejects(r.request({ url: `${ONION}/json_rpc`, body: '{}' }), /No Tor relay configured/);
  const bad = router({ relays: ['http://not-a-relay.example'] });
  await assert.rejects(bad.request({ url: `${ONION}/json_rpc`, body: '{}' }), PolicyError);
});

test('isolation keys differ per node and rotate on demand', () => {
  const r = router();
  const host = 'plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion';
  assert.notEqual(r.isolationFor('a.onion', 1), r.isolationFor('b.onion', 1));
  const before = r.isolationFor(host, 38089);
  assert.equal(before, r.isolationFor(host, 38089));
  r.rotateIsolation(ONION);
  assert.notEqual(before, r.isolationFor(host, 38089));
  const s1 = r.isolationFor('a.onion', 1);
  r.newIdentity();
  assert.notEqual(s1, r.isolationFor('a.onion', 1), 'new session -> new circuits');
});

test('relays: gateways and WebSocket bridges only', () => {
  assert.deepEqual(parseRelay(GW), { kind: 'gateway', address: GW });
  assert.deepEqual(parseRelay('[2001:db8::7]:12298:uEiAxkAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), { kind: 'gateway', address: '[2001:db8::7]:12298:uEiAxkAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
  assert.deepEqual(parseRelay('wss://bridge.example/tor'), { kind: 'bridge', url: 'wss://bridge.example/tor' });
  assert.throws(() => parseRelay('https://example.com'));
  assert.throws(() => parseRelay('example.com:443'));
  const list = parseRelayList(`# comment\n${GW}\n\nwss://b.example/tor  # mine\n${GW}`);
  assert.equal(list.length, 2, 'comments, blanks and duplicates dropped');
  assert.equal(relayShort(list[0]), 'gateway 152.236.3.22');
  assert.equal(relayShort(list[1]), 'bridge b.example');
});

function fakeMember(label: string, behavior: (target: string) => 'ok' | 'fail', calls: string[]): RelayMember {
  return {
    label,
    short: label,
    close() {},
    async connect(target: string) {
      calls.push(`${label}->${target}`);
      if (behavior(target) === 'fail') throw new Error(`${label} down`);
      return { target, via: label } as never;
    },
  };
}

test('relay pool: sticks to a working relay, fails over for the SAME target', async () => {
  const calls: string[] = [];
  let aUp = true;
  const pool = new RelayPool([], {
    members: [
      fakeMember('A', () => (aUp ? 'ok' : 'fail'), calls),
      fakeMember('B', () => 'ok', calls),
    ],
  });
  const changes: string[] = [];
  pool.onChange = (s) => changes.push(s);
  await pool.connect('1.1.1.1:443');
  await pool.connect('2.2.2.2:443');
  assert.deepEqual(calls, ['A->1.1.1.1:443', 'A->2.2.2.2:443']);
  aUp = false;
  const sock = await pool.connect('3.3.3.3:9001') as unknown as { target: string; via: string };
  assert.deepEqual(sock, { target: '3.3.3.3:9001', via: 'B' });
  assert.deepEqual(calls.slice(2), ['A->3.3.3.3:9001', 'B->3.3.3.3:9001'], 'fallback dials the same Tor relay');
  aUp = true;
  await pool.connect('4.4.4.4:443');
  assert.equal(calls.at(-1), 'B->4.4.4.4:443', 'stays on the relay that works (guard-like)');
  assert.deepEqual(changes, ['A', 'B']);
  const dead = new RelayPool([], { members: [fakeMember('X', () => 'fail', []), fakeMember('Y', () => 'fail', [])] });
  await assert.rejects(dead.connect('5.5.5.5:1'), /no Tor relay reachable.*X down.*Y down/);
});

test('relay pool remembers the preferred relay across sessions', async () => {
  const calls: string[] = [];
  const pool = new RelayPool([], { preferred: 'B', members: [fakeMember('A', () => 'ok', calls), fakeMember('B', () => 'ok', calls)] });
  await pool.connect('1.1.1.1:443');
  assert.deepEqual(calls, ['B->1.1.1.1:443']);
});

test('abort helpers work without AbortSignal.any', async () => {
  const ac = new AbortController();
  const s = anySignal([ac.signal, timeoutSignal(60_000)]);
  assert.equal(s.aborted, false);
  ac.abort();
  assert.equal(s.aborted, true);
  const t = timeoutSignal(10);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(t.aborted, true);
});

test('direct-node failures explain CORS and mixed content', () => {
  const m = explainDirectFailure('http://192.168.1.10:18081/json_rpc', new Error('Failed to fetch'));
  assert.match(m, /--rpc-access-control-origins/);
});

test('md5 matches RFC 1321 vectors', () => {
  assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(md5Hex('The quick brown fox jumps over the lazy dog'), '9e107d9d372bb6826bd81d3542a419d6');
  assert.equal(md5Hex('a'.repeat(1000)), 'cabe45dcc9ae5b66ba86600cca6b8ba8');
});

test('digest auth matches the RFC 2617 example', () => {
  const h = digestAuthHeader(
    { realm: 'testrealm@host.com', qop: 'auth,auth-int', nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093', opaque: '5ccc069c403ebaf9f0171e9517f40e41' },
    'GET', '/dir/index.html', 'Mufasa', 'Circle Of Life', 1, '0a4f113b',
  );
  assert.match(h, /response="6629fae49393a05397450978507c4ef1"/);
  assert.match(h, /qop=auth, nc=00000001, cnonce="0a4f113b"/);
});
