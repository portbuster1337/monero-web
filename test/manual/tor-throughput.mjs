// How fast does the in-page Tor client move data, and does parallelism help?
// Downloads 320 KB /gethashes.bin answers from an onion node: one at a time,
// several at once on one circuit, and several at once on separate circuits.
//   node test/manual/tor-throughput.mjs --url https://127.0.0.1:8444/monero-web/ --node http://…onion:38089 [--n 4]
import fs from 'node:fs';
import { launch } from '../e2e/launch.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const APP = args.url || 'https://127.0.0.1:8444/monero-web/';
const N = Number(args.n || 4);
const PROFILE = `/tmp/opencode/tput-${Date.now()}`;
// gethashes.bin from the stagenet checkpoint at 550000 (epee: block_ids=[checkpoint, genesis], start_height=0)
const BODY = [...fs.readFileSync('/tmp/opencode/epee-check/gethashes.bin')];

const browser = await launch({ browser: args.browser || 'chrome', profile: PROFILE, insecureCerts: APP.startsWith('https://127.0.0.1') });
const page = await browser.newPage();
try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase !== 'boot', { timeout: 60_000 });
  const out = await page.evaluate(async (node, body, n) => {
    const r = window.__xtw.router;
    await r.startTor();
    const get = (iso) => r.request({ url: `${node}/gethashes.bin`, body: new Uint8Array(body), isolation: iso, timeoutMs: 300_000, purpose: 'throughput' }).then((x) => x.body.length);
    const run = async (label, fn) => {
      const t = performance.now();
      const bytes = (await fn()).reduce((a, b) => a + b, 0);
      const s = (performance.now() - t) / 1000;
      return `${label}: ${(bytes / 1024).toFixed(0)} KB in ${s.toFixed(1)} s = ${(bytes / 1024 / s).toFixed(0)} KB/s`;
    };
    const res = [];
    // warm up the circuits first (circuit setup is not what we measure)
    await Promise.all(Array.from({ length: n }, (_, i) => get(`c${i}`)));
    res.push(await run(`${n} one after another, 1 circuit`, async () => { const a = []; for (let i = 0; i < n; i++) a.push(await get('c0')); return a; }));
    res.push(await run(`${n} at once, 1 circuit`, () => Promise.all(Array.from({ length: n }, () => get('c0')))));
    res.push(await run(`${n} at once, ${n} circuits`, () => Promise.all(Array.from({ length: n }, (_, i) => get(`c${i}`)))));
    res.push(await run(`${n} one after another, 1 circuit (again)`, async () => { const a = []; for (let i = 0; i < n; i++) a.push(await get('c1')); return a; }));
    return res;
  }, args.node, BODY, N);
  for (const l of out) console.log(l);
} finally {
  await browser.close();
  fs.rmSync(PROFILE, { recursive: true, force: true });
}
