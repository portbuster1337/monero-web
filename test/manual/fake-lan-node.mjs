// Test helper: a stand-in for "my own node on the LAN". It listens on a
// private address and forwards RPC to a real stagenet node through the local
// Tor daemon, so the wallet's local/LAN code path can be tested end to end.
//
//   node test/manual/fake-lan-node.mjs <listen-host> <listen-port> <upstream-url>
import http from 'node:http';
import { SocksProxyAgent } from 'socks-proxy-agent';

const [host = '127.0.0.1', port = '38081', upstream = 'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089'] = process.argv.slice(2);
const agent = new SocksProxyAgent('socks5h://lan-test:x@127.0.0.1:9050');
let count = 0;

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    count++;
    const body = Buffer.concat(chunks);
    const up = http.request(new URL(req.url, upstream), { method: req.method, agent, headers: { 'Content-Type': req.headers['content-type'] || 'application/json', 'Content-Length': body.length } }, (r) => {
      res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json' });
      r.pipe(res);
    });
    up.on('error', (e) => {
      res.writeHead(502);
      res.end(String(e.message));
    });
    up.end(body);
  });
}).listen(Number(port), host, () => console.log(`fake LAN node on http://${host}:${port} -> ${upstream}`));
setInterval(() => console.log(`requests served: ${count}`), 60_000).unref();
