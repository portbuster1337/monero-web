// Checks the wallet engine (monero-ts worker) runs under the site's security
// headers: create a wallet (keys and seed are made inside the worker) and
// validate an address, then report errors and CSP violations, including
// those raised inside the worker.
//   node test/e2e/csp-check.mjs --browser chrome|firefox --url https://127.0.0.1:8444/monero-web/
import fs from 'node:fs';
import { launch } from './launch.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const APP = args.url || 'https://127.0.0.1:8444/monero-web/';
const BROWSER = args.browser || 'chrome';
const PROFILE = `/tmp/opencode/csp-${BROWSER}-${Date.now()}`;
const browser = await launch({ browser: BROWSER, profile: PROFILE, insecureCerts: APP.startsWith('https://127.0.0.1') });
const page = await browser.newPage();
const problems = [];
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (/Content Security Policy|Refused to|violates/i.test(m.text())) problems.push(`console: ${m.text().slice(0, 200)}`);
});
page.on('workercreated', (w) => {
  if (typeof w.on === 'function') w.on('console', (m) => {
    if (/Content Security Policy|Refused to|violates|error/i.test(m.text())) problems.push(`worker console: ${m.text().slice(0, 200)}`);
  });
});
try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase !== 'boot', { timeout: 60_000 });
  const out = await page.evaluate(async () => {
    const violations = [];
    document.addEventListener('securitypolicyviolation', (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    const c = window.__xtw;
    const t = performance.now();
    const seed = await c.createWallet('csp check', 'mainnet', 'csp-check-password');
    const words = seed.split(' ').length;
    await c.cancelCreate();
    let addressCheck = 'ok';
    try {
      c.store.set({ meta: { network: 'mainnet' } });
      await c.validateAddress('not-an-address');
      addressCheck = 'accepted garbage';
    } catch (e) {
      addressCheck = /valid/i.test(e.message) ? 'rejected garbage (engine answered)' : e.message;
    }
    return { seedWords: words, engineMs: Math.round(performance.now() - t), addressCheck, violations, framed: window.top !== window.self };
  });
  out.problems = problems;
  out.headers = await page.evaluate(async (u) => {
    const r = await fetch(u, { cache: 'no-store' });
    return { page: r.headers.get('content-security-policy')?.includes("frame-ancestors 'none'") ? "frame-ancestors 'none'" : 'none' };
  }, APP);
  console.log(JSON.stringify(out, null, 2));
  if (out.seedWords !== 25 || problems.length || out.violations.length) process.exitCode = 1;
} finally {
  await browser.close();
  fs.rmSync(PROFILE, { recursive: true, force: true });
}
