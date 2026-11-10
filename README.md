# Monero Tor Wallet

A privacy-focused Monero web wallet. It runs entirely in your browser and only
talks to the Monero network **through Tor**. Keys never leave the device, and
the client is built so that a malicious node (or a malicious Tor relay
bridge) can't steal funds or quietly deanonymize you.

- Full wallet in the browser: Monero's own `wallet2` compiled to WebAssembly
  ([monero-ts](https://github.com/woodser/monero-ts)). Scanning, signing and
  decoy selection happen locally; nodes never see your keys.
- Tor in the browser: [Arti](https://gitlab.torproject.org/tpo/core/arti),
  the Tor Project's Rust client, compiled to WebAssembly
  ([tor-js](https://github.com/ethereum/tor-js)). Circuits to `.onion` nodes are
  end-to-end encrypted from the page itself.
- You choose the **Tor relay** the page uses to reach the Tor network (browsers
  can't open raw TCP sockets): the bridge built into the companion server, any
  other WebSocket bridge, a tor-js gateway, or your system Tor daemon.
- Nodes come from [monero.fail](https://monero.fail) (fetched over Tor, from its
  onion mirror), `.onion` first, and every node is cross-checked against
  independent nodes.
- Your own node on this computer or your LAN is supported.

## Quick start

```bash
npm install
npm run build
npm start            # http://127.0.0.1:8787
```

Open <http://127.0.0.1:8787>, create or restore a wallet (pick **Stagenet** to
play with test coins), and that's it: Tor starts in the page, healthy `.onion`
nodes are found and verified, and the wallet syncs.

Stagenet test coins: <https://stagenet-faucet.xmr-tw.org/>.

## How traffic flows

```
 browser tab ─────────────────────────────────────────────────────────────┐
 │ UI (Preact)                                                             │
 │   │                                                                     │
 │ NetRouter  ◄── the only place network requests are made; enforces policy│
 │   │   ▲                                                                 │
 │   │   └── wallet worker (wallet2/WASM): its HTTP is forwarded here      │
 │   ▼                                                                     │
 │ Arti (Tor client, WASM) ── TLS to the first Tor relay ─┐                │
 └────────────────────────────────────────────────────────┼────────────────┘
                                                          │ WebSocket
                                          "Tor relay" bridge (companion /tor)
                                          sees only encrypted Tor link traffic
                                                          │ TCP
                                                    Tor network ──► .onion node
```

Policy enforced by `src/net/router.ts`:

| Destination | Route |
|---|---|
| `.onion` node | Tor (end-to-end encrypted onion circuit) |
| clearnet node | Tor exit (allowed, but `.onion` is always preferred) |
| node on this computer / LAN | direct, **only** after you add it as your node (Tor can't reach private networks) |
| I2P, anything else | refused |

There is no code path that sends a request to a public host without Tor. The
wallet worker itself has `fetch`, `XMLHttpRequest` and `WebSocket` disabled for
anything but its own origin, and the page is served with a strict
Content-Security-Policy (`connect-src 'self'`). **Settings → Network activity**
shows every request and the route it took.

## Why a malicious node doesn't matter

| Attack by a node | Defense |
|---|---|
| Steal funds / keys | Keys never leave the browser; transactions are signed locally. |
| Learn your IP | Every connection goes over Tor. |
| Fake chain / fake incoming payment | The chain is cross-checked (block hash a few blocks below the tip) against independent nodes over separate circuits, at connect time and every 15 minutes. A node that disagrees with the majority, or lags behind, is dropped. |
| Inflate the fee estimate | Before sending, the fee is compared with the median estimate of independent nodes; fees far above it are refused. |
| Link your transaction to your sync session (decoy requests ↔ broadcast) | Transactions are broadcast through a *different* verified `.onion` node over a *fresh* Tor circuit, then confirmed via yet another node. |
| Send fake decoys / omit your real output | wallet2 runs in untrusted-daemon mode and checks that the node returned the real outputs it asked for (with correct keys/masks). |
| Track you across sessions | Locking the wallet rotates all circuit-isolation keys; each node uses its own circuit. |

The Tor relay/bridge you choose is also untrusted: it only forwards TLS
encrypted Tor cells to a Tor relay. It sees your IP (like a Tor guard does) but
not what you do or which node you talk to. The companion's bridge only dials
addresses that are Tor relays in the current consensus, never private
addresses, and only accepts WebSockets from its own origin by default.

## Using your own node

**Settings → Connection → Choose a node**, then e.g. `http://127.0.0.1:18081`
or `http://192.168.1.10:18081` (stagenet: port 38081).

- Local and LAN nodes are reached directly (Tor cannot reach private networks).
  When the page is served by the companion, requests go through its
  `/api/local` proxy, which only reaches private addresses (it resolves names
  and refuses anything that maps to a public IP), so no CORS or mixed-content
  setup is needed on the node.
- Without the companion, the node must allow the page's origin:
  `monerod --rpc-access-control-origins http://127.0.0.1:8787`.
- LAN traffic isn't encrypted unless the node uses https; mark the node
  "trusted" only if it is really yours.
- By default your transactions are still **broadcast over Tor** via an onion
  node, so even a node without `--tx-proxy` doesn't reveal your IP. Running
  your node with `--tx-proxy tor,127.0.0.1:9050,disable_noise` is recommended.
- `--rpc-login` (HTTP digest auth) is supported.

## Choosing the Tor relay

**Settings → Connection → Tor**:

- **Built-in Tor** (default): Arti runs in the page and reaches the Tor network
  through a *relay* you choose:
  - `ws://127.0.0.1:8787/tor` – the bridge in the companion (default).
  - any other bridge, e.g. `wss://bridge.example/tor` – run
    `node server/index.mjs --public --host 0.0.0.0` behind TLS to offer one.
  - a [tor-js gateway](https://github.com/ethereum/tor-js) address
    `ip:port:certhash` (WebRTC).
- **System Tor**: the companion forwards RPC through your Tor daemon
  (auto-detected on `127.0.0.1:9050`/`9150`, or `--socks host:port`), with a
  separate circuit per node (SOCKS isolation).

## Companion server options

```
node server/index.mjs [--host 127.0.0.1] [--port 8787] [--socks host:port | --no-socks]
                      [--public] [--allow-origin <origin|*>] [--allow-host <host>]
                      [--connect-src <csp-source>] [--dist ./dist]
```

`/api/*` endpoints check `Host` (DNS rebinding), `Origin` (CSRF) and a custom
header, and are disabled in `--public` mode.

## Project layout

```
server/            companion: static hosting, Tor bridge, local/System-Tor proxies
src/net/           addr classification, NetRouter (policy), Tor (tor-js) + WebSocket bridge
src/monero/        node list/ranking/verification, daemon RPC, fee check, networks
src/wallet/        main-thread client for the wallet worker (wallet2/WASM)
src/storage/       encrypted vault (PBKDF2-SHA256 600k → AES-256-GCM, IndexedDB)
src/app/           controller (state machine) and settings
src/ui/            Preact UI
public/            wallet.worker.js (wraps monero-ts' worker, no own networking)
test/unit/         node --test unit tests
test/integration/  real wallet2 + Tor + stagenet, from Node
test/e2e/          headless Chrome end-to-end test against the companion
```

## Tests

```bash
npm test                       # unit tests (policy, addresses, fees, verification, bridge allowlist, vault crypto)
npm run typecheck
# real wallet2 + Tor + stagenet from Node (RELAY=direct: Arti dials relays itself)
RELAY=direct node test/integration/stagenet-wallet.ts A [B 0.01]
# full UI flows in headless Chrome against the companion (npm start)
node test/e2e/browser.mjs --wallet B --send-to A --amount 0.01        # restore/unlock, sync, send
node test/e2e/browser.mjs --wallet B --node http://192.168.1.10:38081  # use your own (LAN) node
node test/e2e/browser.mjs --create mainnet --receive --profile /tmp/p  # new mainnet wallet
```

The integration/E2E tests read test seeds from `.test-wallets/stagenet.json`
(`{"A": {"seed", "address", "restoreHeight"}, "B": …}`).

Attack simulations (`test/manual/`):

- `malicious-node.mjs --lie-chain` – a node that serves a different chain
  (e.g. to fake a payment). Expose it as an onion service and run
  `malicious-e2e.mjs <onion> chain`: the wallet refuses to use it.
- `malicious-node.mjs --inflate-fee 100` – a node that inflates its fee
  estimate. `malicious-e2e.mjs <onion> fee`: the review screen flags the fee
  and the Send button is disabled.
- `relay-check.mjs <relay>` – start Tor through a given relay (bridge URL,
  tor-js gateway, or `system`) and reach an onion node.
- `fake-lan-node.mjs` – a stand-in for a node on your LAN.

## Notes

- Verified on stagenet (all broadcast over Tor; confirmed on-chain):
  `3e7300b5…` A→B from Node (wallet2 + in-page Tor stack),
  `e6ad773a…` B→A from the browser UI via automatic onion nodes,
  `9d00f7bb…` B→A from the browser UI while syncing from an own LAN node
  (broadcast still went over Tor via an onion node), `7473465d…` B→A on the
  final build. A malicious node serving a fake chain was refused, and one
  inflating fees ×100 had the send blocked.
- The first sync of a **stagenet** wallet downloads ~1.7M block hashes from the
  last stagenet checkpoint (wallet2 behavior), which takes several minutes over
  Tor; mainnet has recent checkpoints and syncs new wallets quickly.
- The page must be a secure context (https, `http://localhost`/`127.0.0.1`, or
  `.onion`) so the vault can use WebCrypto.
- This is new software; review it before trusting it with real funds.
