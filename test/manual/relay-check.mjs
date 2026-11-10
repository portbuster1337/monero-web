// Checks a Tor relay choice in the real browser stack: start Tor through the
// given relay (WebSocket bridge or tor-js gateway) and reach a stagenet onion
// node with it.
//   node test/manual/relay-check.mjs <relay> [onion-node-url]
import puppeteer from 'puppeteer-core';

const relay = process.argv[2] || 'ws://127.0.0.1:8787/tor';
const node = process.argv[3] || 'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089';
const browser = await puppeteer.launch({
  executablePath: '/tmp/opencode/chrome-headless-shell-linux64/chrome-headless-shell',
  headless: true,
  args: ['--no-sandbox'],
  userDataDir: `/tmp/opencode/relay-check-${Date.now()}`,
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto('http://127.0.0.1:8787/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase !== 'boot');
const out = await page.evaluate(async (relay, node) => {
  const c = window.__xtw;
  if (relay === 'system') c.updateSettings({ torMode: 'system' });
  else c.updateSettings({ relay, torMode: 'builtin' });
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
