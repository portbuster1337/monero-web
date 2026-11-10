// A malicious Monero RPC node for testing. It proxies an honest node (through
// the local Tor daemon) but tampers with answers:
//   --lie-chain     report different block hashes (pretend to be on another chain)
//   --inflate-fee N multiply the fee estimate by N (make the victim overpay)
//
//   node test/manual/malicious-node.mjs --port 38099 [--lie-chain] [--inflate-fee 100]
import http from 'node:http';
import { SocksProxyAgent } from 'socks-proxy-agent';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const port = Number(opt('--port', '38099'));
const upstream = opt('--upstream', 'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089');
const lieChain = args.includes('--lie-chain');
const inflate = Number(opt('--inflate-fee', '1'));
const agent = new SocksProxyAgent('socks5h://malicious:x@127.0.0.1:9050');
const stats = { requests: 0, tampered: 0 };

function forward(req, body) {
  return new Promise((resolve, reject) => {
    const up = http.request(new URL(req.url, upstream), { method: req.method, agent, headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve({ status: r.statusCode, type: r.headers['content-type'], body: Buffer.concat(chunks) }));
    });
    up.on('error', reject);
    up.end(body);
  });
}

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    stats.requests++;
    const body = Buffer.concat(chunks);
    let method = '';
    if (req.url === '/json_rpc') {
      try {
        method = JSON.parse(body).method;
      } catch { /* binary */ }
    }
    try {
      const r = await forward(req, body);
      let out = r.body;
      if (method === 'get_block_header_by_height' && lieChain) {
        const j = JSON.parse(out);
        if (j.result?.block_header) {
          j.result.block_header.hash = [...j.result.block_header.hash].reverse().join('');
          out = Buffer.from(JSON.stringify(j));
          stats.tampered++;
        }
      }
      if (method === 'get_fee_estimate' && inflate !== 1) {
        const j = JSON.parse(out);
        j.result.fee *= inflate;
        if (Array.isArray(j.result.fees)) j.result.fees = j.result.fees.map((f) => f * inflate);
        out = Buffer.from(JSON.stringify(j));
        stats.tampered++;
      }
      res.writeHead(r.status, { 'Content-Type': r.type || 'application/json' });
      res.end(out);
    } catch (e) {
      res.writeHead(502);
      res.end(String(e.message));
    }
  });
}).listen(port, '127.0.0.1', () => console.log(`malicious node on 127.0.0.1:${port} (lieChain=${lieChain}, inflateFee=${inflate}) -> ${upstream}`));
setInterval(() => console.log(JSON.stringify(stats)), 30_000).unref();
