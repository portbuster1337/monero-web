// Traces wallet2's block-hash and block requests during a scan, with the scan
// prefetcher in between, against a clearnet stagenet node (no Tor: this only
// checks that the prefetcher predicts wallet2's requests). Needs
// .test-wallets/stagenet.json.
//
//   node test/manual/prefetch-trace.ts [node-url] [wallet A|B|mainnet:<blocks back>] [restore-height]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import { decode, decodeShallow, getBlob, getNum, arrayLength } from '../../src/net/epee.ts';
import { ScanPrefetcher, parseHex32 } from '../../src/wallet/scanPrefetch.ts';

const require = createRequire(import.meta.url);
const moneroTs = require('monero-ts');
const [node = 'http://node.monerodevs.org:38089', name = 'B', heightArg] = process.argv.slice(2);
const me = JSON.parse(fs.readFileSync('.test-wallets/stagenet.json', 'utf8'))[name] ?? {};
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

// one connection per request, like streams over Tor (monerod allows 3 per IP)
function post(url: string, body: Uint8Array | string): Promise<{ status: number; statusText: string; headers: Record<string, string>; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', Connection: 'close' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers: {}, body: new Uint8Array(Buffer.concat(chunks)) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : Buffer.from(body));
  });
}

const pf = new ScanPrefetcher({
  post: (origin, path, body) => post(origin + path, body),
  blockHash: async (origin, height) => {
    const r = await post(`${origin}/json_rpc`, JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'on_get_block_hash', params: [height] }));
    const h = parseHex32(JSON.parse(new TextDecoder().decode(r.body)).result);
    if (!h) throw new Error('no hash');
    return h;
  },
});

pf.debug = (m) => log('  pf:', m);
const hex = (b?: Uint8Array) => (b ? Buffer.from(b).toString('hex').slice(0, 8) : '-');
let traced = 0;
moneroTs.HttpClient.request = async (req: any) => {
  const isBinary = req.body instanceof Uint8Array;
  const path = new URL(req.uri).pathname;
  let line = '';
  if (isBinary && (path === '/gethashes.bin' || path === '/getblocks.bin')) {
    const q = decode(req.body);
    const ids = getBlob(q, 'block_ids')!;
    line = `${path} top=${hex(ids.subarray(0, 32))} ids=${ids.length / 32} fields=${[...q.keys()].join(',')} info=${getNum(q, 'requested_info') ?? '-'}`;
  }
  const before = { ...pf.stats };
  let res;
  try {
    res = await pf.request(req.uri, req.body, () => post(req.uri, req.body));
  } catch (e) {
    log('REQUEST FAILED', path, (e as Error).message);
    throw e;
  }
  if (line && traced < 60) {
    const r = decodeShallow(res.body);
    const n = path === '/gethashes.bin' ? (getBlob(r, 'm_block_ids')?.length ?? 0) / 32 : arrayLength(r, 'blocks');
    log(`${line} -> start=${getNum(r, 'start_height')} n=${n} ${pf.stats.hits > before.hits ? 'HIT' : 'miss'}`);
    traced++;
  }
  return { statusCode: res.status, statusText: res.statusText, headers: res.headers, body: isBinary ? res.body : new TextDecoder().decode(res.body) };
};

// "mainnet:N": a fresh empty mainnet wallet restored N blocks back
let net = moneroTs.MoneroNetworkType.STAGENET;
let seed = me.seed;
let restoreHeight = Number(heightArg ?? me.restoreHeight);
if (name.startsWith('mainnet:')) {
  net = moneroTs.MoneroNetworkType.MAINNET;
  const keys = await moneroTs.createWalletKeys({ networkType: net, language: 'English', proxyToWorker: false });
  seed = await keys.getSeed();
  const tip = JSON.parse(new TextDecoder().decode((await post(`${node}/json_rpc`, JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info' }))).body)).result.height;
  restoreHeight = tip - Number(name.slice(8));
}
const wallet = await moneroTs.createWalletFull({
  networkType: net,
  password: 'trace-test',
  seed,
  restoreHeight,
  server: { uri: node, proxyToWorker: false },
  proxyToWorker: false,
});
pf.setHashTarget(await wallet.getRestoreHeight());
const r = await wallet.sync();
log('synced', await wallet.getHeight(), 'blocks', r.getNumBlocksFetched(), 'prefetch stats', JSON.stringify(pf.stats));
await wallet.close();
process.exit(0);
