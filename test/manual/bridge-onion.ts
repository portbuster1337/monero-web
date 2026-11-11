// Manual check: in-browser Tor stack (tor-js + WebSocket bridge) reaching a stagenet .onion node.
import { TorTransport } from '../../src/net/tor.ts';
import { parseRelayList } from '../../src/net/relays.ts';
import { storage } from 'tor-js/wasm-file';
const bridge = process.argv[2] || 'ws://127.0.0.1:8787/tor'; // npm run bridge
const node = process.argv[3] || 'http://ykqlrp7lumcik3ubzz3nfsahkbplfgqshavmgbxb4fauexqzat6idjad.onion:38089';
const t0 = Date.now();
const tor = new TorTransport(parseRelayList([bridge]), { storage: new storage.MemoryStorage() });
tor.onStatus((s) => console.log(`[status +${Date.now() - t0}ms] ${s.state}: ${s.message}${s.error ? ' - ' + s.error : ''}`));
await tor.start();
const t1 = Date.now();
const r = await tor.fetch(`${node}/json_rpc`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, isolationKey: 'test-1',
  body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info' }), timeoutMs: 120000 });
const j = JSON.parse(new TextDecoder().decode(r.body));
console.log('onion via bridge:', r.status, `${Date.now() - t1}ms`, 'height', j.result.height, j.result.nettype);
tor.close();
process.exit(0);
