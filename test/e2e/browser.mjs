// End-to-end test of the wallet UI in a real headless browser (Chrome or Firefox), against any static copy of the site (e.g. the GitHub Pages emulator, test/e2e/pages-sim.mjs).
//
//   node test/e2e/browser.mjs [--wallet B] [--send-to A --amount 0.01] [--timeout-min 40]
//
// Resumable: uses a persistent browser profile, so a wallet restored in an
// earlier run is unlocked instead of restored again.
import fs from 'node:fs';
import path from 'node:path';
import { launch, trackRequests } from './launch.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const WALLET = args.wallet || 'B';
const SEND_TO = args['send-to'];
const AMOUNT = args.amount || '0.01';
const TIMEOUT = Number(args['timeout-min'] || 40) * 60_000;
const APP = args.url || 'http://127.0.0.1:8820/';
const BROWSER = args.browser || 'chrome';
const PASSWORD = 'e2e-password-123';
const OUT = args.out || '/tmp/opencode/e2e';
const PROFILE = args.profile || `/tmp/opencode/e2e-profile-${BROWSER}`;

fs.mkdirSync(OUT, { recursive: true });
const wallets = fs.existsSync(".test-wallets/stagenet.json") ? JSON.parse(fs.readFileSync(".test-wallets/stagenet.json", "utf8")) : {};
const me = wallets[WALLET] ?? {};
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
let shot = 0;
const screenshot = async (page, name) => {
  const file = path.join(OUT, `${String(++shot).padStart(2, '0')}-${name}.png`);
  await page.screenshot({ path: file });
  log('screenshot', file);
};

// --tor-browser-sim: Firefox configured like Tor Browser (WebRTC disabled, all
// traffic through Tor's SOCKS port, .onion resolved by Tor). Needs a Tor
// daemon on 127.0.0.1:9050 standing in for Tor Browser's built-in Tor.
const TOR_BROWSER_PREFS = {
  'media.peerconnection.enabled': false,
  'network.proxy.type': 1,
  'network.proxy.socks': '127.0.0.1',
  'network.proxy.socks_port': 9050,
  'network.proxy.socks_version': 5,
  'network.proxy.socks_remote_dns': true,
  'network.dns.blockDotOnion': false,
  'dom.securecontext.allowlist_onions': true, // as in Tor Browser: .onion counts as a secure origin
};
const browser = await launch({
  browser: BROWSER,
  profile: PROFILE,
  insecureCerts: APP.startsWith('https://127.0.0.1'),
  firefoxPrefs: args['tor-browser-sim'] ? TOR_BROWSER_PREFS : {},
});
const page = await browser.newPage();
const origin = new URL(APP).origin;
page.on('console', (m) => {
  const t = m.text();
  if (m.type() === 'error' || /error|fail/i.test(t)) log('console.' + m.type() + ':', t.slice(0, 300));
});
page.on('pageerror', (e) => log('pageerror:', e.message));
const httpOrigins = trackRequests(page);

const state = () => page.evaluate(() => {
  const s = window.__xtw?.state;
  if (!s) return null;
  return {
    phase: s.phase, tor: s.tor.state, torMsg: s.tor.message, conn: s.conn.status, connMsg: s.conn.message,
    node: s.conn.node?.url, verify: s.conn.verify ? { ok: s.conn.verify.ok, reason: s.conn.verify.reason, height: s.conn.verify.height } : null,
    sync: { ...s.sync }, balance: String(s.balance), unlocked: String(s.unlocked), txs: s.txs.length, relay: s.tor.via,
    activity: window.__xtw.activity.reduce((a, e) => ((a[e.via] = (a[e.via] || 0) + 1), a), {}),
  };
});
const waitFor = async (pred, what, ms = TIMEOUT, every = 5000) => {
  const end = Date.now() + ms;
  let last = '';
  for (;;) {
    const s = await state();
    if (s && (await pred(s))) return s;
    const line = s ? `${s.phase} tor=${s.tor} conn=${s.conn} (${s.connMsg}) sync=${s.sync.state} ${Math.round(s.sync.percent)}% h=${s.sync.height}/${s.sync.target}` : 'no state';
    if (line !== last) {
      log(`waiting for ${what}: ${line}`);
      last = line;
    }
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, every));
  }
};
const fill = async (selector, value) => {
  await page.waitForSelector(selector, { visible: true });
  await page.$eval(selector, (el) => { el.value = ''; });
  await page.type(selector, value);
};
const clickText = async (text, tag = 'button') => {
  const el = await page.waitForSelector(`::-p-xpath(//${tag}[contains(normalize-space(.), ${JSON.stringify(text)})])`, { visible: true });
  await el.click();
};

try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  let s = await waitFor((x) => x.phase !== 'boot', 'boot', 60_000, 500);
  log('phase:', s.phase);
  await screenshot(page, `start-${s.phase}`);

  if (s.phase === 'welcome' && args.create) {
    await clickText('Create a new wallet');
    await page.waitForSelector('input[type="password"]');
    if (args.create === 'stagenet') await clickText('Stagenet (test)');
    const pws = await page.$$('input[type="password"]');
    await pws[0].type(PASSWORD);
    await pws[1].type(PASSWORD);
    await clickText('Create wallet');
    await page.waitForSelector('[data-testid="seed"]', { timeout: 120_000 });
    log('seed words shown:', await page.$$eval('[data-testid="seed"] li', (els) => els.length));
    await clickText('I have written down my seed', 'label');
    await clickText('Open wallet');
  } else if (s.phase === 'welcome') {
    await clickText('Restore from seed');
    await page.waitForSelector('textarea');
    await fill('form input:not([type])', `Wallet ${WALLET}`);
    await clickText('Stagenet (test)');
    await fill('textarea', me.seed);
    await page.$eval('details.advanced', (d) => { d.open = true; });
    await fill('input[inputmode="numeric"]', String(me.restoreHeight));
    const pws = await page.$$('input[type="password"]');
    await pws[0].type(PASSWORD);
    await pws[1].type(PASSWORD);
    await screenshot(page, 'restore-form');
    await clickText('Restore wallet');
  } else if (s.phase === 'unlock') {
    await page.type('input[type="password"]', PASSWORD);
    await clickText('Unlock');
  }

  s = await waitFor((x) => x.phase === 'wallet', 'wallet to open', 120_000, 1000);
  await screenshot(page, 'wallet-opened');
  if (args.node) {
    // choose "my own node" through the Settings UI
    await page.click('[data-testid="conn-pill"]');
    await page.waitForSelector('[data-testid="status"]');
    const radios = await page.$$('input[name="node"]');
    await radios[args.node === 'auto' ? 0 : 1].click();
    if (args.node !== 'auto') {
      await fill('[data-testid="custom-node"]', args.node);
      if (args.trusted) await clickText('This is my node', 'label');
    }
    await screenshot(page, 'settings-own-node');
    await clickText('Save & reconnect');
    await page.waitForFunction(() => !document.querySelector('.modal button.btn-primary[disabled]'), { timeout: 10 * 60_000 });
    await page.keyboard.press('Escape');
    const want = args.node === 'auto' ? null : args.node;
    s = await waitFor((x) => x.conn === 'connected' && (!want || x.node === want), `connection to ${args.node}`, 10 * 60_000);
  }
  s = await waitFor((x) => x.conn === 'connected', 'node connection', 10 * 60_000);
  log('connected:', s.node, 'verify:', JSON.stringify(s.verify));
  await screenshot(page, 'connected');
  if (args['lock-during-sync']) {
    // Lock while the blockchain scan is running: the wallet must close right
    // away and stop making requests.
    s = await waitFor((x) => x.sync.state === 'syncing' && x.sync.percent > 3 && x.sync.percent < 90, 'scan in progress', 10 * 60_000, 1000);
    const walletReqs = () => page.evaluate(() => window.__xtw.activity.filter((a) => (a.purpose || '').startsWith('wallet ')).length);
    const before = await walletReqs();
    log(`scanning at ${s.sync.percent.toFixed(1)}% (${s.sync.height}/${s.sync.target}); clicking Lock`);
    const tLock = Date.now();
    await page.click('[aria-label="Lock"]');
    const locked = await waitFor((x) => x.phase === 'unlock', 'unlock screen after Lock', 5 * 60_000, 250).then(() => true, () => false);
    const lockMs = Date.now() - tLock;
    log(locked ? `LOCKED: unlock screen shown ${lockMs} ms after clicking Lock` : `LOCK FAILED: still not locked after ${lockMs} ms`);
    await screenshot(page, 'after-lock');
    await new Promise((r) => setTimeout(r, 20_000));
    const afterLock = (await walletReqs()) - before;
    const late = await page.evaluate((t) => window.__xtw.activity.filter((a) => (a.purpose || '').startsWith('wallet ') && a.at > t).map((a) => `${a.path} ${a.status ?? a.error ?? ''}`), tLock + Math.max(lockMs, 0) + 2000);
    log(`wallet requests started after the lock (+2s grace): ${late.length}${late.length ? ' ' + JSON.stringify(late.slice(0, 5)) : ''}; total since click: ${afterLock}`);
    s = await state();
    log('state after lock:', JSON.stringify({ phase: s.phase, balance: s.balance, txs: s.txs, sync: s.sync.state }));
    if (!locked || late.length) process.exitCode = 1;
    await browser.close();
    process.exit();
  }
  s = await waitFor((x) => x.sync.state === 'synced', 'sync');
  log('synced at', s.sync.height, 'balance', s.balance, 'unlocked', s.unlocked, 'txs', s.txs);
  await screenshot(page, 'synced');
  if (args.receive) {
    await clickText('Receive');
    await page.waitForSelector('[data-testid="receive-address"]', { timeout: 120_000 });
    log('receive address:', await page.$eval('[data-testid="receive-address"]', (e) => e.textContent));
    await screenshot(page, 'receive');
    await page.keyboard.press('Escape');
  }

  if (SEND_TO) {
    const dest = wallets[SEND_TO].address;
    const need = BigInt(Math.round(Number(AMOUNT) * 1e12));
    s = await waitFor((x) => BigInt(x.unlocked) > need, `unlocked balance > ${AMOUNT} XMR`, TIMEOUT, 15000);
    await page.click('[data-testid="open-send"]');
    await fill('[data-testid="send-address"]', dest);
    await fill('[data-testid="send-amount"]', AMOUNT);
    if (args.speed === 'fast') await page.click('[data-testid="speed-fast"]');
    await screenshot(page, 'send-form');
    await page.click('[data-testid="review-send"]');
    await page.waitForSelector('[data-testid="fee-check"]', { timeout: 10 * 60_000 });
    const review = await page.evaluate(() => ({
      amount: document.querySelector('[data-testid="review-amount"]')?.textContent,
      fee: document.querySelector('[data-testid="review-fee"]')?.textContent,
      check: document.querySelector('[data-testid="fee-check"]')?.textContent,
      confirmsIn: document.querySelector('[data-testid="review-eta"]')?.textContent,
      note: document.querySelector('.modal .note')?.textContent,
    }));
    log('review:', JSON.stringify(review));
    await screenshot(page, 'send-review');
    await page.click('[data-testid="confirm-send"]');
    await page.waitForSelector('[data-testid="sent-hash"]', { timeout: 10 * 60_000 });
    const hashes = await page.$$eval('[data-testid="sent-hash"]', (els) => els.map((e) => e.textContent));
    log('SENT tx:', hashes.join(','));
    const tSent = Date.now();
    await screenshot(page, 'sent');
    await clickText('Done');
    s = await waitFor((x) => x.txs > 0, 'tx list', 60_000, 2000);
    await screenshot(page, 'after-send');
    if (args['wait-confirm']) {
      // how soon after its block is mined does the wallet show the payment as confirmed?
      const sent = () => page.evaluate((h) => {
        const t = window.__xtw.state.txs.find((x) => x.hash === h);
        return t && { pending: t.pending, height: t.height, confirmations: t.confirmations, timestamp: t.timestamp };
      }, hashes[0]);
      for (;;) {
        const tx = await sent();
        if (tx && !tx.pending && tx.height) {
          const shownAt = Date.now();
          log(`CONFIRMED in block ${tx.height} (${tx.confirmations} confirmation${tx.confirmations === 1 ? '' : 's'}), ${Math.round((shownAt - tSent) / 1000)} s after sending; shown ${Math.round(shownAt / 1000 - tx.timestamp)} s after the block's timestamp`);
          await screenshot(page, 'confirmed');
          break;
        }
        if (Date.now() - tSent > 30 * 60_000) throw new Error('not confirmed within 30 min');
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  // open settings to capture the connection status + network activity log
  await page.click('[data-testid="conn-pill"]');
  await page.waitForSelector('[data-testid="status"]');
  await screenshot(page, 'settings-connection');
  await clickText('Network activity');
  await screenshot(page, 'settings-activity');

  s = await state();
  log('final state:', JSON.stringify(s));
  const broadcasts = await page.evaluate(() => window.__xtw.activity.filter((a) => /send_?raw_?transaction/.test(a.path)).map((a) => `${a.via} -> ${a.host} ${a.path} ${a.status ?? a.error}`));
  log('broadcast requests:', JSON.stringify(broadcasts));
  log('browser:', await page.evaluate(() => navigator.userAgent));
  log('HTTP(S) origins contacted by the browser:', JSON.stringify(Object.fromEntries(httpOrigins)));
  const external = [...httpOrigins.keys()].filter((o) => o !== origin);
  log(external.length ? `EXTERNAL ORIGINS: ${external.join(' ')}` : `No HTTP request left the browser except to the site itself (${origin}); Tor traffic went through ${s.relay}.`);
} catch (e) {
  log('E2E FAILED:', e.message);
  await screenshot(page, 'failure').catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
