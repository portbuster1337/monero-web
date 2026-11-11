// Quick cross-browser check of the static site: start the in-page Tor client
// with the site's default relays (nothing installed, no companion) and reach a
// stagenet .onion node through it.
//   node test/e2e/tor-check.mjs [--browser chrome|firefox] [--url http://127.0.0.1:8820/]
import { launch, trackRequests } from './launch.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const BROWSER = args.browser || 'chrome';
const APP = args.url || 'http://127.0.0.1:8820/';
const NODE = args.node || 'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089';

const browser = await launch({ browser: BROWSER, profile: `/tmp/opencode/torcheck-${BROWSER}-${Date.now()}`, insecureCerts: APP.startsWith('https://127.0.0.1') });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const origins = trackRequests(page);
try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase !== 'boot', { timeout: 60_000 });
  const out = await page.evaluate(async (node) => {
    const c = window.__xtw;
    const res = { userAgent: navigator.userAgent, relays: c.state.relays, secureContext: window.isSecureContext };
    const t0 = performance.now();
    try {
      await c.router.startTor();
      res.torReadyMs = Math.round(performance.now() - t0);
      res.via = c.state.tor.via;
      const t1 = performance.now();
      const r = await c.router.request({ url: `${node}/json_rpc`, body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info' }), purpose: 'tor check', timeoutMs: 120000 });
      const info = JSON.parse(new TextDecoder().decode(r.body)).result;
      res.onion = { status: r.status, via: r.via, ms: Math.round(performance.now() - t1), height: info.height, nettype: info.nettype };
    } catch (e) {
      res.error = String(e && e.message);
      res.torLog = c.router.torLogs.slice(-8);
    }
    return res;
  }, NODE);
  out.pageErrors = errors;
  out.originsContacted = Object.fromEntries(origins);
  console.log(JSON.stringify(out, null, 2));
} finally {
  await browser.close();
}
