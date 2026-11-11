// Captures onboarding screens (welcome, new-wallet form, seed) in a fresh profile.
import puppeteer from 'puppeteer-core';

const OUT = process.argv[2] || '/tmp/opencode/screens';
const browser = await puppeteer.launch({
  executablePath: '/tmp/opencode/chrome-headless-shell-linux64/chrome-headless-shell',
  headless: true,
  acceptInsecureCerts: true,
  args: ['--no-sandbox', '--ignore-certificate-errors'],
  userDataDir: `/tmp/opencode/screens-profile-${Date.now()}`,
  defaultViewport: { width: 1100, height: 900 },
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !m.text().includes('WebSocket') && errors.push(m.text()));
await page.goto(process.env.XTW_URL || 'https://127.0.0.1:8443/xmr-tor-wallet/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__xtw && window.__xtw.state.phase === 'welcome');
await page.screenshot({ path: `${OUT}-1-welcome.png` });
const click = async (text) => (await page.waitForSelector(`::-p-xpath(//button[contains(normalize-space(.), ${JSON.stringify(text)})])`)).click();
await click('Create a new wallet');
await page.waitForSelector('input[type="password"]');
await click('Stagenet (test)');
const pws = await page.$$('input[type="password"]');
await pws[0].type('screens-password');
await pws[1].type('screens-password');
await page.screenshot({ path: `${OUT}-2-create.png` });
await click('Create wallet');
await page.waitForSelector('[data-testid="seed"]', { timeout: 120000 });
const words = await page.$$eval('[data-testid="seed"] li', (els) => els.length);
await page.screenshot({ path: `${OUT}-3-seed.png` });
console.log(JSON.stringify({ seedWords: words, errors }));
await browser.close();
