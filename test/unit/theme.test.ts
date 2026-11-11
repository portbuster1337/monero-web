import test from 'node:test';
import assert from 'node:assert/strict';
import { THEMES, getTheme, resolveTheme } from '../../src/ui/theme.ts';

test('themes: "System" follows the device, the others are fixed', () => {
  assert.equal(resolveTheme('system', true), 'light');
  assert.equal(resolveTheme('system', false), 'dark');
  for (const t of THEMES.filter((x) => x.id !== 'system')) {
    assert.equal(resolveTheme(t.id, true), t.id);
    assert.equal(resolveTheme(t.id, false), t.id);
  }
});

test('themes: unknown or missing saved values fall back to "System"', () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
  assert.equal(getTheme(), 'system');
  store.set('xtw-theme', 'sepia');
  assert.equal(getTheme(), 'sepia');
  store.set('xtw-theme', '<script>');
  assert.equal(getTheme(), 'system');
  delete (globalThis as any).localStorage;
});

test('themes: the boot script knows the same themes', async () => {
  const { readFile } = await import('node:fs/promises');
  const boot = await readFile(new URL('../../public/theme.js', import.meta.url), 'utf8');
  const listed = JSON.parse(/var themes = (\[[^\]]*\])/.exec(boot)![1].replace(/'/g, '"'));
  assert.deepEqual(listed.sort(), THEMES.map((t) => t.id).filter((id) => id !== 'system').sort());
});
