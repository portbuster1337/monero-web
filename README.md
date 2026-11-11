# Monero Tor Wallet

**Use it: <https://portbuster.codeberg.page/xmr-tor-wallet/>** · source:
<https://codeberg.org/portbuster/xmr-tor-wallet>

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

The live copy above is hosted this way. Codeberg Pages serves the `pages`
branch of a repository at `https://<user>.codeberg.page/<repo>/`:

```bash
git remote add origin https://codeberg.org/<user>/<repo>.git
npm install
npm run deploy        # builds and pushes dist/ to the pages branch
```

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
npm test                     # unit tests: policy, relays, verification, fees, vault, bridge allowlist
npm run typecheck
node test/e2e/pages-sim.mjs  # GitHub Pages emulator: https://127.0.0.1:8443/xmr-tor-wallet/ (static files only)
node test/e2e/tor-check.mjs --browser chrome|firefox --url https://127.0.0.1:8443/xmr-tor-wallet/
node test/e2e/browser.mjs --browser chrome|firefox --url https://127.0.0.1:8443/xmr-tor-wallet/ \
  --wallet B --send-to A --amount 0.001          # restore, sync and send in a real browser
node test/e2e/browser.mjs --browser firefox --tor-browser-sim --create mainnet ...   # Tor Browser mode
RELAY=direct node test/integration/stagenet-wallet.ts A    # wallet2 + Tor from Node
```

E2E/integration tests read test seeds from `.test-wallets/stagenet.json`.
`test/manual/` has attack simulations (a node serving a fake chain, a node
inflating fees) and helpers.

## Notes

- The first sync of a **stagenet** wallet downloads ~1.7M block hashes from the
  last stagenet checkpoint (wallet2 behavior): several minutes over Tor.
  Mainnet has recent checkpoints and syncs new wallets quickly.
- The page must be a secure context (https, `http://localhost`, or `.onion`).
- The default relay is a public tor-js gateway its operators describe as a
  demo; for anything serious add more relays (your own bridge, or relays.json).
- This is new software built on experimental components (tor-js); review it
  before trusting it with real funds.
