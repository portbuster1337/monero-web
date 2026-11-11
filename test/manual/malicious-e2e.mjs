// Browser test against a malicious node (see malicious-node.mjs):
//   node test/manual/malicious-e2e.mjs <onion-url> chain   -> wallet must refuse the node
//   node test/manual/malicious-e2e.mjs <onion-url> fee     -> wallet must block the overpriced send
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const [nodeUrl, scenario = 'chain'] = process.argv.slice(2);
const OUT = `/tmp/opencode/malicious-${scenario}`;
const wallets = JSON.parse(fs.readFileSync('.test-wallets/stagenet.json', 'utf8'));
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);
const browser = await puppeteer.launch({
  executablePath: '/tmp/opencode/chrome-headless-shell-linux64/chrome-headless-shell',
  headless: true,
  acceptInsecureCerts: true,
  args: ['--no-sandbox', '--ignore-certificate-errors'],
  userDataDir: '/tmp/opencode/e2e-profile',
  defaultViewport: { width: 1100, height: 900 },
});
const page = await browser.newPage();
page.on('pageerror', (e) => log('pageerror', e.message));
const state = () => page.evaluate(() => {
  const s = window.__xtw.state;
  return { phase: s.phase, conn: s.conn.status, msg: s.conn.message, node: s.conn.node?.url, verify: s.conn.verify && { ok: s.conn.verify.ok, reason: s.conn.verify.reason }, sync: s.sync.state, unlocked: String(s.unlocked) };
});
const waitFor = async (pred, what, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const s = await state();
    if (pred(s)) return s;
    if (Date.now() > end) throw new Error(`timeout: ${what} (last: ${JSON.stringify(s)})`);
    await new Promise((r) => setTimeout(r, 3000));
  }
};
try {
  await page.goto(process.env.XTW_URL || 'https://127.0.0.1:8443/xmr-tor-wallet/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase === 'unlock');
  await page.type('input[type="password"]', 'e2e-password-123');
  await page.keyboard.press('Enter');
  await waitFor((s) => s.phase === 'wallet', 'unlock', 60_000);
  // pick the malicious node through the UI
  await page.click('[data-testid="conn-pill"]');
  await page.waitForSelector('[data-testid="status"]');
  const radios = await page.$$('input[name="node"]');
  await radios[1].click();
  await page.waitForSelector('[data-testid="custom-node"]');
  await page.$eval('[data-testid="custom-node"]', (el) => { el.value = ''; });
  await page.type('[data-testid="custom-node"]', nodeUrl);
  await (await page.waitForSelector('::-p-xpath(//button[contains(., "Save & reconnect")])')).click();
  if (scenario === 'chain') {
    const s = await waitFor((x) => x.conn === 'error' || (x.conn === 'connected' && x.node === nodeUrl), 'verdict on the malicious node', 6 * 60_000);
    log('verdict:', JSON.stringify(s));
    await page.keyboard.press('Escape');
    await page.screenshot({ path: `${OUT}-1.png` });
    await page.click('[data-testid="conn-pill"]');
    await page.waitForSelector('[data-testid="status"]');
    await page.screenshot({ path: `${OUT}-2.png` });
    log(s.conn === 'error' && /disagrees/.test(s.msg) ? 'PASS: malicious node refused' : 'FAIL: malicious node accepted');
  } else {
    const s = await waitFor((x) => x.conn === 'connected' && x.node === nodeUrl && x.sync === 'synced', 'sync via the fee-inflating node', 8 * 60_000);
    log('connected to fee-inflating node:', JSON.stringify(s));
    await page.keyboard.press('Escape');
    await waitFor((x) => BigInt(x.unlocked) > 2_000_000_000n, 'unlocked funds', 30 * 60_000);
    await page.click('[data-testid="open-send"]');
    await page.type('[data-testid="send-address"]', wallets.A.address);
    await page.type('[data-testid="send-amount"]', '0.001');
    await page.click('[data-testid="review-send"]');
    await page.waitForSelector('[data-testid="fee-check"]', { timeout: 5 * 60_000 });
    const r = await page.evaluate(() => ({
      fee: document.querySelector('[data-testid="review-fee"]').textContent,
      check: document.querySelector('[data-testid="fee-check"]').textContent,
      sendDisabled: document.querySelector('[data-testid="confirm-send"]').disabled,
    }));
    log('review:', JSON.stringify(r));
    await page.screenshot({ path: `${OUT}-1.png` });
    log(r.sendDisabled && /malicious/.test(r.check) ? 'PASS: overpriced send blocked' : 'FAIL: overpriced send allowed');
  }
  // restore automatic node selection for later runs
  await page.evaluate(() => window.__xtw.updateSettings({ nodeMode: 'auto' }));
} catch (e) {
  log('ERROR', e.message);
  await page.screenshot({ path: `${OUT}-error.png` }).catch(() => {});
} finally {
  await browser.close();
}
