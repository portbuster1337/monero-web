import test from 'node:test';
import assert from 'node:assert/strict';
import { NetRouter, PolicyError, parseTorEntry, digestAuthHeader } from '../../src/net/router.ts';
import { md5Hex } from '../../src/net/md5.ts';

const ONION = 'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089';

function router(extra: Partial<ConstructorParameters<typeof NetRouter>[0]> = {}) {
  return new NetRouter({ torMode: 'builtin', relay: 'ws://127.0.0.1:1/tor', companion: null, localNodes: [], ...extra });
}

test('policy: onion and clearnet nodes only go through Tor', () => {
  const r = router();
  assert.deepEqual(r.route(ONION), { kind: 'onion', via: 'tor' });
  assert.deepEqual(r.route('https://node.example.com'), { kind: 'clearnet', via: 'tor' });
  const sys = router({ torMode: 'system', companion: '' });
  assert.deepEqual(sys.route('https://node.example.com'), { kind: 'clearnet', via: 'system-tor' });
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

test('isolation keys differ per node and rotate on demand', () => {
  const r = router();
  const a = r.isolationFor('a.onion', 1);
  const b = r.isolationFor('b.onion', 1);
  assert.notEqual(a, b);
  assert.equal(a, r.isolationFor('a.onion', 1));
  r.rotateIsolation('http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089');
  const host = 'plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion';
  const before = r.isolationFor(host, 38089);
  r.rotateIsolation(ONION);
  assert.notEqual(before, r.isolationFor(host, 38089));
  const s1 = r.isolationFor('a.onion', 1);
  r.newIdentity();
  assert.notEqual(s1, r.isolationFor('a.onion', 1), 'new session -> new circuits');
});

test('parseTorEntry accepts bridges and tor-js gateways only', () => {
  assert.deepEqual(parseTorEntry('wss://bridge.example/tor'), { kind: 'bridge', url: 'wss://bridge.example/tor' });
  assert.equal(parseTorEntry('152.236.3.22:12298:uEiCH0VdbhryzJcMtCfB0vLA4sOvHdQ4hq5w7CopcwU59bQ').kind, 'gateway');
  assert.throws(() => parseTorEntry('http://example.com'), PolicyError);
  assert.throws(() => parseTorEntry(''), PolicyError);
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
