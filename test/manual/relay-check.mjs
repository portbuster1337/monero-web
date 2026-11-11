// Checks a Tor relay choice in the real browser stack: start Tor through the
// given relay (WebSocket bridge or tor-js gateway) and reach a stagenet onion
// node with it. XTW_URL selects the wallet copy (default: Pages emulator).
//   node test/manual/relay-check.mjs <relay> [onion-node-url]
import puppeteer from 'puppeteer-core';

const relay = process.argv[2] || '152.236.3.22:12298:uEiCH0VdbhryzJcMtCfB0vLA4sOvHdQ4hq5w7CopcwU59bQ';
const node = process.argv[3] || 'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089';
const browser = await puppeteer.launch({
  executablePath: '/tmp/opencode/chrome-headless-shell-linux64/chrome-headless-shell',
  headless: true,
  acceptInsecureCerts: true,
  args: ['--no-sandbox', '--ignore-certificate-errors'],
  userDataDir: `/tmp/opencode/relay-check-${Date.now()}`,
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto(process.env.XTW_URL || 'https://127.0.0.1:8443/xmr-tor-wallet/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase !== 'boot');
const out = await page.evaluate(async (relay, node) => {
  const c = window.__xtw;
  c.updateSettings({ relays: [relay] });
  const t0 = performance.now();
  const res = { relay };
  try {
    await c.router.startTor();
    res.torReadyMs = Math.round(performance.now() - t0);
    const t1 = performance.now();
    const r = await c.router.request({ url: `${node}/json_rpc`, body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info' }), purpose: 'relay check', timeoutMs: 120000 });
    const info = JSON.parse(new TextDecoder().decode(r.body)).result;
    res.onion = { status: r.status, via: r.via, ms: Math.round(performance.now() - t1), height: info.height, nettype: info.nettype };
  } catch (e) {
    res.error = String(e && e.message);
  }
  res.torLogTail = c.router.torLogs.slice(-4);
  return res;
}, relay, node);
console.log(JSON.stringify(out, null, 2));
await browser.close();
