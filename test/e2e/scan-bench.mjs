// Measures how long a wallet's first scan takes in a real browser, with the
// scan prefetcher on or off (same wallet, same node).
//
//   node test/e2e/scan-bench.mjs --url https://127.0.0.1:8443/monero-web/ \
//     --wallet B --node http://…onion:38089 --prefetch on|off
//   node test/e2e/scan-bench.mjs … --mainnet-blocks 3000 --node http://…onion:18089
import fs from 'node:fs';
import { launch } from './launch.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const APP = args.url || 'https://127.0.0.1:8443/monero-web/';
const BROWSER = args.browser || 'chrome';
const PREFETCH = args.prefetch !== 'off';
const MAINNET_BLOCKS = args['mainnet-blocks'] ? Number(args['mainnet-blocks']) : 0;
const NETWORK = MAINNET_BLOCKS ? 'mainnet' : 'stagenet';
const PROFILE = `/tmp/opencode/bench-${BROWSER}-${Date.now()}`;
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

const browser = await launch({ browser: BROWSER, profile: PROFILE, insecureCerts: APP.startsWith('https://127.0.0.1') });
const page = await browser.newPage();
page.on('pageerror', (e) => log('pageerror:', e.message));
try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.evaluate((on) => localStorage.setItem('xtw-prefetch', on ? 'on' : 'off'), PREFETCH);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase !== 'boot', { timeout: 60_000 });

  let seed;
  let height;
  if (MAINNET_BLOCKS) {
    // a fresh, empty mainnet wallet restored a few days back
    seed = await page.evaluate(async () => {
      const s = await window.__xtw.createWallet('tmp', 'mainnet', 'bench-password-1');
      await window.__xtw.cancelCreate();
      return s;
    });
    const tip = await page.evaluate(async (node) => {
      const c = window.__xtw;
      await c.router.startTor();
      const r = await c.router.request({ url: `${node}/json_rpc`, body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info' }), timeoutMs: 120_000 });
      return JSON.parse(new TextDecoder().decode(r.body)).result.height;
    }, args.node);
    height = tip - MAINNET_BLOCKS;
  } else {
    const w = JSON.parse(fs.readFileSync('.test-wallets/stagenet.json', 'utf8'))[args.wallet || 'B'];
    seed = w.seed;
    height = w.restoreHeight;
  }
  log(`${NETWORK} wallet, restore height ${height}, prefetch ${PREFETCH ? 'on' : 'off'}, node ${args.node || 'auto'}`);
  await page.evaluate(async (o) => {
    const c = window.__xtw;
    if (o.node) c.updateSettings({ nodeMode: 'custom', customNodes: { [o.network]: { url: o.node } } });
    await c.restoreWallet({ name: 'bench', network: o.network, password: 'bench-password-1', seed: o.seed, height: o.height });
  }, { node: args.node, network: NETWORK, seed, height });

  const sample = () => page.evaluate(() => {
    const s = window.__xtw.state;
    const recent = window.__xtw.activity.slice(-3).map((a) => `${a.path} ${a.status ?? a.error ?? ''} ${a.ms ?? ''}ms`);
    return { conn: s.conn.status, msg: s.conn.message, sync: s.sync.state, err: s.sync.error, h: s.sync.height, target: s.sync.target, stats: window.__xtw.scanStats, recent };
  });
  let s;
  let tConn = 0;
  const deadline = Date.now() + Number(args['timeout-min'] || 40) * 60_000;
  let lastLog = 0;
  for (;;) {
    s = await sample();
    if (!tConn && s.conn === 'connected') {
      tConn = Date.now();
      log('connected');
    }
    if (tConn && s.sync === 'synced') break;
    if (Date.now() - lastLog > 30_000) {
      log(`${s.conn} ${s.sync}${s.err ? ` (${s.err})` : ''} ${s.h}/${s.target} ${JSON.stringify(s.stats)} last: ${s.recent.join(' | ')}`);
      lastLog = Date.now();
    }
    if (Date.now() > deadline) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 1000));
  }
  const scanSec = (Date.now() - tConn) / 1000;
  const reqs = await page.evaluate(() => window.__xtw.activity.filter((a) => (a.purpose || '').match(/^(wallet|scan prefetch) /)).length);
  const result = { network: NETWORK, prefetch: PREFETCH, restoreHeight: height, syncedAt: s.h, scanSeconds: scanSec, stats: s.stats, requestsLogged: reqs };
  log('RESULT', JSON.stringify(result));
  if (args.out) fs.appendFileSync(args.out, JSON.stringify(result) + '\n');
} catch (e) {
  log('BENCH FAILED:', e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
  fs.rmSync(PROFILE, { recursive: true, force: true });
}
