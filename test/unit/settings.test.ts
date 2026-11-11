import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_RELAYS, loadSettings, saveSettings } from '../../src/app/settings.ts';
import { parseRelayList } from '../../src/net/relays.ts';

test('settings: a node RPC password is never written to storage', () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
  const s = loadSettings();
  s.customNodes = { mainnet: { url: 'http://127.0.0.1:18081', username: 'me', password: 'hunter2-secret' } };
  saveSettings(s);
  const raw = [...store.values()].join('');
  assert.ok(raw.includes('127.0.0.1:18081') && raw.includes('"me"'));
  assert.ok(!raw.includes('hunter2-secret'));
  delete (globalThis as any).localStorage;
});

test('the wallet ships with at least one usable public Tor relay', () => {
  const relays = parseRelayList(BUILTIN_RELAYS);
  assert.ok(relays.length >= 1);
  assert.ok(relays.every((r) => r.kind === 'gateway' || r.kind === 'bridge'));
});
