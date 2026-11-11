// Integration test (Node): real monero-ts wallet (wallet2 compiled to WASM)
// whose HTTP is routed through NetRouter -> tor-js (Arti) -> WebSocket bridge
// -> Tor -> stagenet .onion nodes.
//
//   node test/integration/stagenet-wallet.ts <walletName A|B> [sendTo A|B] [amountXmr]
//
// Needs .test-wallets/stagenet.json (test seeds). RELAY=direct lets Arti dial
// Tor relays itself (Node only); a wss:// bridge also works.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import { storage } from 'tor-js/wasm-file';
import { NetRouter } from '../../src/net/router.ts';
import { shortHost } from '../../src/net/addr.ts';
import { fetchNodeList, rankNodes, findHealthyNodes, verifyChain, builtinNodes } from '../../src/monero/nodes.ts';
import { DaemonClient } from '../../src/monero/daemon.ts';
import { checkFee } from '../../src/monero/fees.ts';
import { formatXmr, parseXmr } from '../../src/monero/units.ts';

const require = createRequire(import.meta.url);
const moneroTs = require('monero-ts');

const [name = 'A', sendTo, amountStr = '0.01'] = process.argv.slice(2);
const wallets = JSON.parse(fs.readFileSync('.test-wallets/stagenet.json', 'utf8'));
const me = wallets[name];
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

// RELAY: a tor-js gateway, a wss:// bridge, or "direct" (Node only: Arti dials relays itself)
const router = new NetRouter(
  { relays: (process.env.RELAY || '152.236.3.22:12298:uEiCH0VdbhryzJcMtCfB0vLA4sOvHdQ4hq5w7CopcwU59bQ').split(','), localNodes: [] },
  { torStorage: new storage.MemoryStorage() },
);
router.onTorStatus((s) => log('tor:', s.state, s.message));

// Route every HTTP request made by the WASM wallet through the router.
let walletRequests = 0;
moneroTs.HttpClient.request = async (req: any) => {
  const isBinary = req.body instanceof Uint8Array;
  walletRequests++;
  const res = await router.request({
    url: req.uri,
    method: req.method,
    body: req.body,
    username: req.username || undefined,
    password: req.password || undefined,
    timeoutMs: 300_000,
    purpose: `wallet ${new URL(req.uri).pathname}`,
  });
  return { statusCode: res.status, statusText: res.statusText, headers: res.headers, body: isBinary ? res.body : new TextDecoder().decode(res.body) };
};

await router.startTor();
log('Tor ready');

let list;
try {
  list = await fetchNodeList(router, 'stagenet');
  log(`monero.fail: ${list.nodes.length} stagenet nodes via ${list.source}`);
} catch (e) {
  log('monero.fail unavailable, using built-in list:', (e as Error).message);
  list = { nodes: builtinNodes('stagenet'), source: 'builtin' };
}
const ranked = rankNodes(list.nodes);
log('ranked:', ranked.map((n) => `${n.kind}:${shortHost(n.url)}`).join(', '));
const healthy = await findHealthyNodes(router, ranked.map((n) => n.url), 'stagenet', 3, 4, (r) => log(`probe ${shortHost(r.url)}: ${r.ok ? `ok h=${r.info!.height} ${r.info!.latencyMs}ms` : r.error}`));
if (healthy.length < 2) throw new Error('need at least 2 healthy nodes');
const [primary, ...witnesses] = healthy;
const v = await verifyChain(router, primary, witnesses);
log(`verify ${shortHost(primary.url)}: ok=${v.ok} (${v.reason}) at height ${v.height}`);
if (!v.ok) throw new Error('primary node failed verification');

const cacheFile = `.test-wallets/${name}.wallet.json`;
const cached = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : null;
const wallet = cached
  ? await moneroTs.openWalletFull({
    networkType: moneroTs.MoneroNetworkType.STAGENET,
    password: 'integration-test',
    keysData: Buffer.from(cached.keys, 'base64'),
    cacheData: Buffer.from(cached.cache, 'base64'),
    proxyToWorker: false,
    server: { uri: primary.url },
  })
  : await moneroTs.createWalletFull({
    networkType: moneroTs.MoneroNetworkType.STAGENET,
    password: 'integration-test',
    seed: me.seed,
    restoreHeight: me.restoreHeight,
    proxyToWorker: false,
    server: { uri: primary.url },
  });
async function persist() {
  const [keys, cache] = await wallet.getData();
  fs.writeFileSync(cacheFile, JSON.stringify({ keys: Buffer.from(keys).toString('base64'), cache: Buffer.from(cache).toString('base64') }));
}
const saver = setInterval(() => persist().catch(() => {}), 60_000);
await wallet.setDaemonConnection({ uri: primary.url }, false); // untrusted node
log('wallet', name, cached ? '(cached)' : '(new)', (await wallet.getPrimaryAddress()).slice(0, 12) + '…', 'height', await wallet.getHeight(), 'restore height', await wallet.getRestoreHeight());

let lastPct = -10;
const syncListener = new (class extends moneroTs.MoneroWalletListener {
  async onSyncProgress(height: number, _s: number, endHeight: number, pct: number) {
    if (pct * 100 - lastPct >= 10) {
      lastPct = pct * 100;
      log(`sync ${height}/${endHeight} ${(pct * 100).toFixed(0)}%`);
    }
  }
})();
let result;
for (let attempt = 1; ; attempt++) {
  try {
    result = await wallet.sync(syncListener);
    break;
  } catch (e) {
    const failed = router.activity.filter((a) => a.error).slice(-3);
    log(`sync attempt ${attempt} failed: ${(e as Error).message}; recent errors:`, failed.map((f) => `${f.path}: ${f.error}`).join(' | '));
    if (attempt >= 5) throw e;
    await persist().catch(() => {});
  }
}
log(`synced: ${result.getNumBlocksFetched()} blocks fetched, receivedMoney=${result.getReceivedMoney()}, wallet requests=${walletRequests}`);
await persist();
const balance: bigint = await wallet.getBalance();
const unlocked: bigint = await wallet.getUnlockedBalance();
log(`balance ${formatXmr(balance)} XMR, unlocked ${formatXmr(unlocked)} XMR, height ${await wallet.getHeight()}`);
for (const tx of await wallet.getTxs()) {
  log(`  tx ${tx.getHash().slice(0, 16)}… ${tx.getIsIncoming() ? 'in ' : 'out'} confirmed=${tx.getIsConfirmed()} height=${tx.getHeight() ?? '-'} in=${formatXmr(tx.getIncomingAmount() ?? 0n)} out=${formatXmr(tx.getOutgoingAmount() ?? 0n)} fee=${formatXmr(tx.getFee() ?? 0n)}`);
}

if (sendTo) {
  const amount = parseXmr(amountStr);
  const dest = wallets[sendTo].address;
  if (unlocked < amount) throw new Error(`not enough unlocked balance to send ${amountStr} XMR`);
  const tx = await wallet.createTx({ accountIndex: 0, address: dest, amount, relay: false });
  const fee: bigint = tx.getFee();
  const weight: number = tx.getWeight();
  const estimates = await Promise.all(witnesses.map((w) => new DaemonClient(router, w.url).getFeeEstimate().catch(() => null)));
  const fc = checkFee(fee, weight, 0, estimates.filter((e): e is NonNullable<typeof e> => !!e));
  log(`created tx ${tx.getHash()} fee=${formatXmr(fee)} weight=${weight} feeCheck=${fc.level} (${fc.message}) expected<=${fc.expected !== undefined ? formatXmr(fc.expected) : '?'}`);
  if (fc.level === 'block') throw new Error('fee check failed');

  // Broadcast through a different node than the one we synced from, over a fresh circuit.
  const bnode = witnesses.find((w) => v.agree.includes(w.url)) ?? witnesses[0];
  router.rotateIsolation(bnode.url);
  await wallet.setDaemonConnection({ uri: bnode.url }, false);
  const hashes = await wallet.relayTxs([tx]);
  await wallet.setDaemonConnection({ uri: primary.url }, false);
  log(`relayed via ${shortHost(bnode.url)}: ${hashes.join(',')}`);

  // Confirm propagation by asking the (different) primary node.
  for (let i = 0; i < 20; i++) {
    const st = await new DaemonClient(router, primary.url).getTransactions([tx.getHash()]).catch(() => []);
    if (st.length) {
      log(`seen by ${shortHost(primary.url)}: inPool=${st[0].inPool} height=${st[0].blockHeight ?? '-'}`);
      break;
    }
    await new Promise((r) => setTimeout(r, 6000));
  }
  await wallet.sync();
  log(`after send: balance ${formatXmr(await wallet.getBalance())}, unlocked ${formatXmr(await wallet.getUnlockedBalance())}`);
}

const via = router.activity.reduce<Record<string, number>>((acc, e) => ((acc[e.via] = (acc[e.via] ?? 0) + 1), acc), {});
log('network activity by route:', JSON.stringify(via));
clearInterval(saver);
await persist();
await wallet.close();
router.close();
process.exit(0);
