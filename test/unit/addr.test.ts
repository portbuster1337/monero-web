import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyHost, isValidOnion, parseNodeUrl, shortHost } from '../../src/net/addr.ts';

const ONION = 'plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion';

test('parseNodeUrl: ports and schemes', () => {
  assert.equal(parseNodeUrl(`${ONION}:38089`).url, `http://${ONION}:38089`);
  assert.equal(parseNodeUrl(ONION, 38081).port, 38081, 'bare host gets the network default port');
  assert.equal(parseNodeUrl(`http://${ONION}`).port, 80, 'explicit scheme without port means the scheme default');
  assert.equal(parseNodeUrl('https://node.example.com').url, 'https://node.example.com');
  assert.equal(parseNodeUrl('https://node.example.com:443').url, 'https://node.example.com');
  assert.equal(parseNodeUrl('node.example.com:80').port, 80);
  assert.equal(parseNodeUrl('[::1]:18081').url, 'http://[::1]:18081');
  assert.equal(parseNodeUrl('HTTP://Node.Example.COM:18089/json_rpc').url, 'http://node.example.com:18089');
});

test('parseNodeUrl: rejects bad input', () => {
  assert.throws(() => parseNodeUrl(''));
  assert.throws(() => parseNodeUrl('ftp://x.example'));
  assert.throws(() => parseNodeUrl('http://user:pw@x.example'), /credentials/);
  assert.throws(() => parseNodeUrl('http://short.onion'), /onion/);
  assert.throws(() => parseNodeUrl('x.example:99999'));
});

test('classifyHost: onion / i2p / local / lan / clearnet', () => {
  assert.equal(classifyHost(ONION), 'onion');
  assert.equal(classifyHost('abc.b32.i2p'), 'i2p');
  for (const h of ['127.0.0.1', '127.8.9.1', 'localhost', '::1', 'node.localhost']) assert.equal(classifyHost(h), 'local', h);
  for (const h of ['10.0.0.5', '172.16.0.1', '172.31.255.1', '192.168.1.10', '169.254.3.3', '100.64.1.1', 'fd00::1', 'fe80::1', 'mynode.local', 'nas.lan', 'box.home.arpa', 'mynode']) {
    assert.equal(classifyHost(h), 'lan', h);
  }
  for (const h of ['8.8.8.8', '172.32.0.1', '192.169.0.1', 'node.sethforprivacy.com', '2a01:4f8::1']) assert.equal(classifyHost(h), 'clearnet', h);
});

test('isValidOnion requires v3 addresses', () => {
  assert.ok(isValidOnion(ONION));
  assert.ok(isValidOnion(`sub.${ONION}`));
  assert.ok(!isValidOnion('expyuzz4wqqyqhjn.onion'), 'v2 onions are dead');
});

test('shortHost keeps onions readable', () => {
  assert.equal(shortHost(`http://${ONION}:38089`), 'plowsof3t5…clfaid.onion:38089');
  assert.equal(shortHost('http://192.168.1.2:18081'), '192.168.1.2:18081');
});
