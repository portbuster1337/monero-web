import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayAllowlist, isNonPublicIp, normalizeHostPort } from '../../bridge/relays.mjs';
import { deriveKey, seal, unseal } from '../../src/storage/vault.ts';

test('bridge never dials private or special addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.ok(isNonPublicIp(ip), ip);
  }
  for (const ip of ['8.8.8.8', '185.220.101.1', '2a01:4f8::1']) assert.ok(!isNonPublicIp(ip), ip);
});

test('bridge targets must be ip:port of a known relay', () => {
  const list = new RelayAllowlist({ log: { info() {}, warn() {} } as unknown as Console });
  list.addrs = new Set(['185.220.101.1:9001', '2a01:4f8::1:443']);
  list.ips = new Set(['185.220.101.1', '2a01:4f8::1']);
  assert.equal(list.check('185.220.101.1:9001'), null);
  assert.equal(list.check('[2a01:4f8::1]:443'), null);
  assert.equal(list.check('185.220.101.1:9002'), null, 'known relay IP, moved ORPort');
  assert.match(String(list.check('185.220.101.1:25')), /not a known Tor relay/, 'no low service ports');
  assert.match(String(list.check('1.2.3.4:9001')), /not a known Tor relay/);
  assert.match(String(list.check('127.0.0.1:9050')), /not a public address/);
  assert.match(String(list.check('example.com:443')), /ip:port/);
  assert.equal(normalizeHostPort('[::1]:1')?.host, '::1');
});

test('vault: AES-GCM sealed wallet data round-trips; wrong password fails', async () => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey('correct horse', salt, 1000);
  const payload = { keys: new Uint8Array([1, 2, 3]), cache: new Uint8Array(70_000).fill(7), primaryAddress: '5Abc' };
  const { iv, data } = await seal(key, payload, 'wallet-1');
  assert.ok(!Buffer.from(data).includes(Buffer.from('5Abc')), 'ciphertext does not leak plaintext');
  const back = await unseal(key, iv, data, 'wallet-1');
  assert.deepEqual(back.keys, payload.keys);
  assert.equal(back.cache.length, 70_000);
  assert.equal(back.primaryAddress, '5Abc');
  const wrong = await deriveKey('wrong', salt, 1000);
  await assert.rejects(unseal(wrong, iv, data, 'wallet-1'), /Wrong password/);
  await assert.rejects(unseal(key, iv, data, 'wallet-2'), /Wrong password/, 'bound to the wallet id');
});
