# Monero Tor Wallet

**Use it: <https://portbuster1337.github.io/monero-web/>** (also on Codeberg: <https://portbuster.codeberg.page/monero-web/>) · source: <https://github.com/portbuster1337/monero-web>

A privacy-focused Monero wallet that runs **entirely in your browser** and
only talks to the Monero network **through Tor**. It's a static website: host
it on GitHub Pages (or any static host), open it, done — nothing to install,
no server of its own, nothing ever sent to whoever hosts the files.

- **Wallet**: Monero's own `wallet2`, compiled to WebAssembly
  ([monero-ts](https://github.com/woodser/monero-ts)), runs in a Web Worker.
  Keys, scanning, decoy selection and signing never leave the browser.
- **Tor**: [Arti](https://gitlab.torproject.org/tpo/core/arti), the Tor
  Project's Rust client, compiled to WebAssembly
  ([tor-js](https://github.com/ethereum/tor-js)), runs in the page. Circuits to
  `.onion` nodes are end-to-end encrypted from the page itself.
- **Nodes** come from [monero.fail](https://monero.fail), fetched over Tor from
  its onion mirror, `.onion` first. Every node is cross-checked against
  independent nodes, so a malicious one can't fake your balance or inflate fees.
- **Storage**: the wallet is encrypted (PBKDF2-SHA256 600k → AES-256-GCM, on
  top of wallet2's own encryption) in the browser's IndexedDB.
- **Several wallets** in one tab, each with its own password: click the wallet
  name to switch. Opening another wallet saves and closes the current one.
- **Themes**: System, Light, Dark, Midnight (pure black) and Sepia, from the
  start screen or *Settings → Appearance*.

## Monero's privacy features

Transactions are built and signed by Monero's own wallet code (wallet2), so
they use everything Monero has: **RingCT** (amounts hidden in Pedersen
commitments, Bulletproofs+ range proofs), **CLSAG ring signatures** with 16
ring members, and **stealth addresses** — every output gets a one-time key on
chain, for payments you send and ones you receive. To receive, the wallet
scans the chain with your private view key; each *Receive* address is a fresh
subaddress, so payers can't link your payments to each other.

## Where everything runs

| Action | Runs in | What leaves the browser |
|---|---|---|
| Create/restore wallet, seed, keys | browser (WASM) | nothing |
| Encrypt/decrypt the wallet | browser (WebCrypto) | nothing |
| Tor (circuits, onion services, crypto) | browser (Arti/WASM) | encrypted Tor cells to the Tor relay entry point |
| Fetch the node list (monero.fail onion) | browser, over Tor | over Tor |
| Node health checks & chain verification | browser, over Tor | over Tor |
| Blockchain scanning | browser (wallet2/WASM) | block downloads over Tor |
| Fee check, building & signing transactions | browser | nothing |
| Broadcasting | browser, over Tor | the signed tx, over Tor |

The site's host only serves static files (HTML/JS/WASM). It never receives
keys, addresses, balances or transactions — there's no API to send them to.
It can see that *someone* loaded the page (like any website); open the wallet
in Tor Browser, or host your own copy, if that matters to you.

## Host it on Codeberg Pages

The live copy above is hosted this way. Codeberg Pages (git-pages) serves the
`pages` branch of a repository at `https://<user>.codeberg.page/<repo>/`:

1. In the repository: *Settings → Webhooks → Add webhook → Forgejo*, target
   URL `https://<user>.codeberg.page/<repo>/`, branch filter `pages`, trigger
   on push. (New accounts can't use the old Pages server; without this hook
   the site answers *400 Bad Request*.)
2. Build and publish:

   ```bash
   git remote add origin https://codeberg.org/<user>/<repo>.git
   npm install
   npm run deploy        # builds the site and force-pushes it to the pages branch
   ```

`npm run deploy` also writes a `_headers` file, so Codeberg sends real
security headers: the page's Content-Security-Policy with `frame-ancestors
'none'`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, and a
policy for the wallet engine's worker that allows it **no network access at
all** (wallet2's requests go through the page's router).

## Host it on GitHub Pages

1. Fork/push this repository to GitHub.
2. *Settings → Pages → Build and deployment → Source: GitHub Actions*.
3. Push to `main`. The included workflow (`.github/workflows/pages.yml`)
   tests, builds and publishes `dist/` to `https://<user>.github.io/<repo>/`.

All paths are relative, so sub-paths work. The page carries its own
Content-Security-Policy (`<meta>`), because Pages can't send headers; it also
refuses to run inside frames. Any other static host works the same way:
`npm run build` and upload `dist/` (IPFS, nginx, S3, …), or try it locally:

```bash
npm install
npm run build
npm start            # vite preview: http://127.0.0.1:8787
```

## How the browser reaches Tor (no install)

Browsers can't open TCP connections, so the in-page Tor client reaches the
Tor network through a **Tor relay entry point** that browsers can talk to:

- a public [tor-js gateway](https://github.com/ethereum/tor-js) (WebRTC) —
  one ships as the default, so it works out of the box;
- any WebSocket bridge (`wss://…/tor`), e.g. one you run with
  `npm run bridge` (`bridge/index.mjs`);
- a site can offer its own relays in `relays.json` (tried first).

The entry point only forwards **TLS-encrypted Tor link traffic** to Tor
relays: it learns your IP address (like any Tor guard), not what you do or
which node you talk to. The wallet sticks to one working relay (like Tor's
guards) and only falls back to the next one if it fails; a relay can't steer
which Tor relays you connect to. Choose your own in *Settings → Connection*.

**Tor Browser / Brave Tor windows** block WebRTC. There the wallet detects that
the browser itself routes over Tor (it can load monero.fail's `.onion` mirror —
normal browsers refuse to resolve `.onion` names, so the probe leaks nothing)
and uses the browser's own Tor connection, with nodes that allow cross-origin
requests. A `wss://` bridge relay also works there.

## Fast scans over Tor

wallet2 downloads blocks one batch at a time and asks for the next batch only
after it has parsed and scanned the last one, so the network sits idle while
it works, and over Tor a single download is slow anyway (two at once move
about twice as much data). Its next requests are predictable, though: it
always continues from the last block of the previous answer. The scan
prefetcher (`src/wallet/scanPrefetch.ts`) downloads the next two batches from
the **same node** while wallet2 works, and hands them over when wallet2 asks.
A prefetched answer is used only if it was made for exactly the request
wallet2 sends (same starting block, same options; the answer itself proves the
block is on the node's chain); anything else — a reorg, another node, an
error — just sends wallet2's own request. The node sees the block ranges it
would see anyway.

Measured in a browser over Tor (a new mainnet wallet restored 1,500 blocks
back, same onion node, runs alternating): **93–164 s with prefetching,
222–711 s without** (`test/e2e/scan-bench.mjs`). Tor speed varies a lot from
one circuit to the next; a stream that stops delivering data is noticed after
90 s and retried on a new circuit.

A long scan is saved every 5 minutes (once it has made progress), so locking,
switching wallets or closing the tab mid-scan loses little work.

**Lock** closes the wallet at once, even in the middle of a scan: its
engine's network access is cut, the scan is stopped and saved, and the
worker holding the keys is terminated.

## Confirmation speed

Monero mines a block about every 2 minutes, and a transaction normally gets
into the next one: fees only matter when more is waiting than fits in a block.

- **Standard** lets wallet2 choose: its lowest fee when the pool is quiet, the
  normal fee when blocks are filling up.
- **Fast** reads the transaction pool of an independent node and pays the
  cheapest fee level (at least normal) that should make the next block.
- The review screen shows when the payment should confirm (e.g. *the next
  block, about 2 min*), and says so when Fast isn't needed.
- Between syncs the wallet asks its node for the chain height every 20 s, so
  new blocks (confirmations, incoming payments) show up within seconds. The
  pace never changes, so it can't tell the node that you just paid someone.
- Received money (and change) can be spent after **10 confirmations**, about
  20 minutes. That's a Monero rule; the wallet shows how long is left.

## Privacy policy in code

`src/net/router.ts` is the only place network requests are made:

| Destination | Route |
|---|---|
| `.onion` node | Tor (end-to-end encrypted onion circuit) |
| clearnet node | Tor exit (allowed, but `.onion` is always preferred) |
| your node on this computer / LAN | direct, **only** after you add it as your node |
| I2P, anything else | refused |

The wallet worker has `fetch`, `XMLHttpRequest` and `WebSocket` disabled for
anything but its own origin; all its traffic is handed to the router.
*Settings → Network activity* shows every request and the route it took.

## Why a malicious node doesn't matter

| Attack by a node | Defense |
|---|---|
| Steal funds / keys | Keys never leave the browser; transactions are signed locally. |
| Learn your IP | Every connection goes over Tor. |
| Fake chain / fake incoming payment | Block hashes are cross-checked against independent nodes over separate circuits — at connect, every 15 minutes, and at the block of every incoming payment. A node that disagrees with the majority or lags behind is dropped. |
| Inflate the fee estimate | The fee is compared with the median estimate of independent nodes; fees far above it are refused. |
| Link your transaction to your sync session | Transactions are broadcast through a *different* verified `.onion` node over a *fresh* circuit, then confirmed via other nodes. |
| Fake decoys / omit your real output | wallet2 runs in untrusted-daemon mode and checks the node returned the real outputs it asked for. |

## Using your own node

*Settings → Connection → Choose a node*:

- **Its `.onion` address** (recommended): works everywhere, over Tor, with no
  node configuration beyond the onion service.
- **On this computer / your LAN** (`http://127.0.0.1:18081`,
  `http://192.168.1.10:18081`): the browser connects directly (Tor can't reach
  private networks). Allow the wallet's origin on the node:
  `monerod --rpc-access-control-origins https://<user>.github.io`. From an
  `https://` page, browsers block plain-`http` LAN addresses (Chrome asks for
  permission instead): give the node https (`--rpc-ssl`) or use its onion.
  Transactions are still broadcast over Tor by default.

## Tests

```bash
npm test                     # unit tests: policy, relays, verification, fees, vault, bridge, scan prefetcher
npm run typecheck
node test/e2e/pages-sim.mjs  # GitHub Pages emulator: https://127.0.0.1:8443/monero-web/ (static files only)
SITE_DIR=… node test/e2e/pages-sim.mjs 8444 /monero-web/ --codeberg   # Codeberg emulator (applies _headers)
U=https://127.0.0.1:8443/monero-web/
node test/e2e/tor-check.mjs --browser chrome|firefox --url $U
node test/e2e/csp-check.mjs --browser chrome|firefox --url $U        # wallet engine under the site's CSP
node test/e2e/browser.mjs --browser chrome|firefox --url $U \
  --wallet B --send-to A --amount 0.001          # restore, sync and send in a real browser
node test/e2e/browser.mjs --url $U --wallet B --lock-during-sync      # lock in the middle of a scan
node test/e2e/wallets.mjs --browser chrome|firefox --url $U           # two wallets, switching, themes
node test/e2e/scan-bench.mjs --url $U --wallet B --node <onion> --prefetch on|off   # scan time
node test/e2e/browser.mjs --browser firefox --tor-browser-sim --create mainnet ...   # Tor Browser mode
node test/manual/prefetch-trace.ts <node> mainnet:3000   # wallet2's requests vs. the prefetcher
node test/manual/tor-throughput.mjs --url $U --node <onion>   # Tor download speed, 1 vs. several at once
RELAY=direct node test/integration/stagenet-wallet.ts A    # wallet2 + Tor from Node
```

E2E/integration tests read test seeds from `.test-wallets/stagenet.json`.
`test/manual/` has attack simulations (a node serving a fake chain, a node
inflating fees) and helpers.

## Notes

- The first sync of a **stagenet** wallet downloads ~1.7M block hashes from the
  last stagenet checkpoint (wallet2 behavior): several minutes over Tor.
  Mainnet has recent checkpoints, so new wallets start scanning almost at once.
- The page must be a secure context (https, `http://localhost`, or `.onion`).
- The default relay is a public tor-js gateway its operators describe as a
  demo; for anything serious add more relays (your own bridge, or relays.json).
- This is new software built on experimental components (tor-js); review it
  before trusting it with real funds.
