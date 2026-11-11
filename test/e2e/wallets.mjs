// End-to-end test of multi-wallet handling and themes in a real browser:
// two wallets with their own passwords in one tab, switching between them
// (also while one is scanning), and picking a color theme.
//
//   node test/e2e/wallets.mjs --browser chrome|firefox --url https://127.0.0.1:8443/monero-web/
import fs from 'node:fs';
import path from 'node:path';
import { launch } from './launch.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const APP = args.url || 'https://127.0.0.1:8443/monero-web/';
const BROWSER = args.browser || 'chrome';
const OUT = args.out || `/tmp/opencode/wallets-${BROWSER}`;
const PROFILE = `/tmp/opencode/wallets-profile-${BROWSER}-${Date.now()}`;
const seeds = JSON.parse(fs.readFileSync('.test-wallets/stagenet.json', 'utf8'));
const PW = { A: 'password-of-wallet-A', B: 'another-password-for-B' };

fs.mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
let shot = 0;
const failures = [];
const check = (ok, what) => {
  log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

const browser = await launch({ browser: BROWSER, profile: PROFILE, insecureCerts: APP.startsWith('https://127.0.0.1') });
const page = await browser.newPage();
page.on('pageerror', (e) => log('pageerror:', e.message));
const screenshot = async (name) => page.screenshot({ path: path.join(OUT, `${String(++shot).padStart(2, '0')}-${name}.png`) });
const state = () => page.evaluate(() => {
  const s = window.__xtw.state;
  return { phase: s.phase, name: s.meta?.name, wallets: s.wallets.map((w) => w.name), sync: s.sync.state, conn: s.conn.status, engines: window.__xtw.engines };
});
const waitFor = async (pred, what, ms = 120_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const s = await state();
    if (pred(s)) return s;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
};
const clickText = async (text, tag = 'button') => {
  const el = await page.waitForSelector(`::-p-xpath(//${tag}[contains(normalize-space(.), ${JSON.stringify(text)})])`, { visible: true });
  await el.click();
};
const fill = async (selector, value) => {
  await page.waitForSelector(selector, { visible: true });
  await page.$eval(selector, (el) => { el.value = ''; });
  await page.type(selector, value);
};
const pick = async (id) => {
  await page.waitForSelector('[data-testid="theme-select"]', { visible: true });
  await page.select('[data-testid="theme-select"]', id);
};
const theme = () => page.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor }));

async function restore(letter) {
  await clickText('Restore from seed');
  await page.waitForSelector('textarea');
  await fill('form input:not([type])', `Wallet ${letter}`);
  await clickText('Stagenet (test)');
  await fill('textarea', seeds[letter].seed);
  await page.$eval('details.advanced', (d) => { d.open = true; });
  await fill('input[inputmode="numeric"]', String(seeds[letter].restoreHeight));
  const pws = await page.$$('input[type="password"]');
  await pws[0].type(PW[letter]);
  await pws[1].type(PW[letter]);
  await clickText('Restore wallet');
  return waitFor((s) => s.phase === 'wallet' && s.name === `Wallet ${letter}`, `wallet ${letter} to open`);
}

async function switchTo(letter, password) {
  await page.click('[data-testid="wallet-switch"]');
  await page.waitForSelector('[data-testid="wallet-list"]');
  await page.click(`[data-wallet-name="Wallet ${letter}"]`);
  await fill('[data-testid="switch-password"]', password);
  const t = Date.now();
  await clickText('Open this wallet');
  return t;
}

try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await waitFor((s) => s.phase === 'welcome', 'welcome', 60_000);

  // ---- themes on the welcome screen
  const seen = {};
  for (const id of ['light', 'dark', 'midnight', 'sepia']) {
    await pick(id);
    seen[id] = await theme();
    await screenshot(`welcome-${id}`);
  }
  log('themes:', JSON.stringify(seen));
  check(Object.entries(seen).every(([id, t]) => t.theme === id), 'each theme choice is applied to the page');
  check(new Set(Object.values(seen).map((t) => t.bg)).size === 4, 'the four themes have four different backgrounds');
  await pick('sepia');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const early = await page.evaluate(() => document.documentElement.dataset.theme);
  check(early === 'sepia', `the chosen theme is kept after a reload (data-theme=${early})`);
  await pick('system');
  const sys = await theme();
  check(sys.theme === 'dark' || sys.theme === 'light', `"System" follows the device (${sys.theme})`);
  await pick('dark');

  // ---- two wallets with their own passwords
  await waitFor((s) => s.phase === 'welcome', 'welcome', 60_000);
  let s = await restore('A');
  log('wallet A open:', JSON.stringify(s));
  await page.click('[data-testid="wallet-switch"]');
  await page.waitForSelector('[data-testid="wallet-list"]');
  await screenshot('switcher-one-wallet');
  await clickText('Add a wallet');
  await waitFor((x) => x.phase === 'welcome', 'welcome after "Add a wallet"');
  s = await restore('B');
  check(s.wallets.length === 2, `both wallets are listed (${s.wallets.join(', ')})`);

  // wallet B starts scanning; switch away while it does
  s = await waitFor((x) => x.sync === 'syncing' || x.conn === 'connected', 'wallet B to connect/scan', 10 * 60_000);
  log('wallet B before switching:', JSON.stringify(s));

  await switchTo('A', PW.B);
  await page.waitForSelector('[role="alert"]', { visible: true, timeout: 30_000 });
  const err = await page.$eval('[role="alert"]', (e) => e.textContent);
  s = await state();
  check(/wrong password/i.test(err) && s.name === 'Wallet B' && s.phase === 'wallet', `wrong password: "${err}", Wallet B stays open`);
  await screenshot('switch-wrong-password');

  await fill('[data-testid="switch-password"]', PW.A);
  let t = Date.now();
  await clickText('Open this wallet');
  s = await waitFor((x) => x.phase === 'wallet' && x.name === 'Wallet A', 'switch to wallet A', 120_000);
  check(true, `switched to Wallet A with its own password in ${Date.now() - t} ms`);
  await screenshot('switched-to-A');
  await new Promise((r) => setTimeout(r, 20_000));
  s = await state();
  check(s.engines === 1, `only the open wallet's engine is running (${s.engines})`);

  t = await switchTo('B', PW.B);
  s = await waitFor((x) => x.phase === 'wallet' && x.name === 'Wallet B', 'switch back to wallet B', 120_000);
  check(true, `switched back to Wallet B in ${Date.now() - t} ms`);

  // ---- appearance settings
  await page.click('[aria-label="Settings"]');
  await clickText('Appearance');
  await page.waitForSelector('[data-testid="theme-picker"]');
  for (const id of ['light', 'midnight']) {
    await page.click(`[data-theme-id="${id}"]`);
    const th = await theme();
    check(th.theme === id, `Settings → Appearance: ${id} applied`);
    await screenshot(`settings-appearance-${id}`);
  }
  await page.keyboard.press('Escape');
  await screenshot('wallet-midnight');

  // ---- lock: the unlock screen offers both wallets
  await page.click('[aria-label="Lock"]');
  s = await waitFor((x) => x.phase === 'unlock', 'unlock screen', 10_000);
  const options = await page.$$eval('select:not([data-testid]) option', (os) => os.map((o) => o.textContent));
  check(options.some((o) => o.startsWith('Wallet A')) && options.some((o) => o.startsWith('Wallet B')), `unlock screen lists both wallets (${options.join(' | ')})`);
  await screenshot('unlock-two-wallets');
} catch (e) {
  log('E2E FAILED:', e.message);
  failures.push(e.message);
  await screenshot('failure').catch(() => {});
} finally {
  await browser.close();
  fs.rmSync(PROFILE, { recursive: true, force: true });
  log(failures.length ? `FAILURES: ${failures.length}` : 'ALL CHECKS PASSED');
  process.exitCode = failures.length ? 1 : 0;
}
