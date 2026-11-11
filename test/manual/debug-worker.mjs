// Debug helper: open the app in headless Chrome, unlock the E2E wallet and
// exercise wallet-worker calls directly.
import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: '/tmp/opencode/chrome-headless-shell-linux64/chrome-headless-shell',
  headless: true,
  acceptInsecureCerts: true,
  args: ['--no-sandbox', '--ignore-certificate-errors'],
  userDataDir: process.argv[2] || '/tmp/opencode/e2e-profile',
});
const page = await browser.newPage();
page.on('console', (m) => {
  const t = m.text();
  if (!t.includes('WebSocket connection')) console.log('console.' + m.type() + ':', t.slice(0, 400));
});
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(process.env.XTW_URL || 'https://127.0.0.1:8443/xmr-tor-wallet/', { waitUntil: 'domcontentloaded' });
await new Promise((r) => setTimeout(r, 3000));
const out = await page.evaluate(async () => {
  const c = window.__xtw;
  const res = { phase: c.state.phase, wallets: c.state.wallets.map((w) => w.name) };
  const time = async (name, fn) => {
    const t0 = performance.now();
    try {
      const v = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 20s')), 20000))]);
      res[name] = `${Math.round(performance.now() - t0)}ms ${JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x))?.slice(0, 200)}`;
    } catch (e) {
      res[name] = `ERROR after ${Math.round(performance.now() - t0)}ms: ${e && e.message}`;
    }
  };
  if (!c.state.wallets.length) return res;
  await time('unlock', () => c.unlock(c.state.wallets[0].id, 'e2e-password-123'));
  const w = c.wallet;
  await time('getHeight', () => w.getHeight());
  await time('getBalances', () => w.getBalances());
  for (const q of [{ isConfirmed: true }, { isConfirmed: false, isIncoming: false }]) {
    await time(`getTxs ${JSON.stringify(q)}`, () => w.worker.invoke(w.id, 'getTxs', [{ txs: [q] }]));
  }
  await time('getTransfers pending-out', () => w.worker.invoke(w.id, 'getTransfers', [{ txs: [{ isConfirmed: false, transferQuery: { isIncoming: false } }] }]));
  await time('wallet.getTxs()', () => w.getTxs());
  await time('getSubaddresses', () => w.getSubaddresses());
  res.conn = c.state.conn;
  res.tor = c.state.tor;
  return res;
});
console.log(JSON.stringify(out, null, 2));
await browser.close();
