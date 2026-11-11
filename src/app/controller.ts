// Application controller: wires Tor, node discovery/verification, the wallet
// worker, encrypted storage and the UI state together.

import { NetRouter, PolicyError, type ActivityEntry } from '../net/router.ts';
import { parseRelayList } from '../net/relays.ts';
import { parseNodeUrl, shortHost, type NodeKind } from '../net/addr.ts';
import type { TorStatus } from '../net/tor.ts';
import { NETWORKS, BLOCK_TIME_S, estimateHeightAt, type Network } from '../monero/networks.ts';
import { builtinNodes, fetchNodeList, findHealthyNodes, probeNode, rankNodes, verifyChain, type ProbeResult, type VerifyResult } from '../monero/nodes.ts';
import { DaemonClient, type FeeEstimate } from '../monero/daemon.ts';
import { checkFee, type FeeCheck } from '../monero/fees.ts';
import { blocksAhead, describeWait, fastPriority } from '../monero/backlog.ts';
import { parseXmr } from '../monero/units.ts';
import { WalletWorker } from '../wallet/walletWorker.ts';
import { Wallet, type TxView, type PreparedTx, type SubaddressView } from '../wallet/wallet.ts';
import { Vault, type VaultMeta } from '../storage/vault.ts';
import { BUILTIN_RELAYS, loadSettings, loadSiteRelays, saveSettings, type Settings, type CustomNode } from './settings.ts';
import { Store } from './store.ts';

export interface ConnState {
  status: 'idle' | 'connecting' | 'connected' | 'error';
  message: string;
  node?: { url: string; kind: NodeKind; height: number; latencyMs: number; custom: boolean };
  verify?: VerifyResult;
  witnesses: string[];
  listSource?: string;
}

export interface SyncState {
  state: 'idle' | 'syncing' | 'synced' | 'error';
  height: number;
  target: number;
  percent: number;
  error?: string;
  lastAt?: number;
}

export type Speed = 'standard' | 'fast';

export interface SendReview {
  address: string;
  txs: PreparedTx[];
  amount: bigint;
  fee: bigint;
  feeCheck: FeeCheck;
  broadcastVia: string;
  /** when it should confirm, from the pool backlog (unknown if that couldn't be read) */
  eta?: string;
  /** "Fast" was chosen but "Standard" would most likely make the same block */
  fastNotNeeded?: boolean;
}

export interface AppState {
  phase: 'boot' | 'welcome' | 'create' | 'restore' | 'unlock' | 'opening' | 'wallet';
  wallets: VaultMeta[];
  /** name of the wallet being opened (phase "opening") */
  opening?: string;
  /** why the last wallet could not be opened, shown on the unlock screen */
  openError?: string;
  /** relays in use, and the defaults (site + built-in) for the settings screen */
  relays: string[];
  defaultRelays: string[];
  secureContext: boolean;
  tor: TorStatus;
  conn: ConnState;
  sync: SyncState;
  meta?: VaultMeta;
  address?: string;
  receive?: SubaddressView;
  balance: bigint;
  unlocked: bigint;
  txs: TxView[];
  bootError?: string;
}

const SYNC_BASE_MS = 60_000;
/** between syncs, how often to ask the node whether a new block arrived */
const NEW_BLOCK_POLL_MS = 20_000;
const SAVE_EVERY_MS = 5 * 60_000;
/**
 * A long scan is paused this often to save its progress (a pause costs the
 * batch wallet2 was downloading), and only once it has got this far since it
 * (re)started, so a slow connection still makes progress between pauses.
 */
const CHECKPOINT_MS = 5 * 60_000;
const CHECKPOINT_MIN_BLOCKS = 2000;
const VERIFY_EVERY_MS = 15 * 60_000;
const NODE_LIST_TTL_MS = 6 * 3600_000;
/** how long a closed wallet may take to finish its last batch and save */
const RETIRE_WAIT_MS = 15_000;

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** true if p settles within ms */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.then(() => true, () => true),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class Controller {
  readonly store: Store<AppState>;
  settings: Settings;
  readonly router: NetRouter;
  #worker: WalletWorker | null = null;
  wallet: Wallet | null = null;
  #key: CryptoKey | null = null;
  #primary: ProbeResult | null = null;
  #witnesses: ProbeResult[] = [];
  #connectSeq = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #syncTimer: ReturnType<typeof setTimeout> | null = null;
  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #polling = false;
  #syncing: Promise<void> | null = null;
  /** set to end the scan loop at its next stop (reconnect, send, lock) */
  #haltSync = false;
  /** money arrived but its block was not cross-checked yet */
  #pendingVerify = false;
  #paused = false;
  #failures = 0;
  #lastVerify = 0;
  #verifiedUpTo = 0;
  #lastSave = 0;
  #pendingCreate: { wallet: Wallet; name: string; network: Network; password: string } | null = null;
  #defaultRelays: string[] = BUILTIN_RELAYS;
  #torStart: Promise<void> | null = null;
  /** wallets that were just closed and are still saving, by id */
  #retiring = new Map<string, Promise<void>>();

  #effectiveRelays(): string[] {
    return this.settings.relays.length ? this.settings.relays : this.#defaultRelays;
  }

  constructor() {
    this.settings = loadSettings();
    this.router = new NetRouter({ relays: this.settings.relays, localNodes: [] });
    this.store = new Store<AppState>({
      phase: 'boot',
      wallets: [],
      relays: this.settings.relays,
      defaultRelays: BUILTIN_RELAYS,
      secureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
      tor: this.router.torStatus,
      conn: { status: 'idle', message: '', witnesses: [] },
      sync: { state: 'idle', height: 0, target: 0, percent: 0 },
      balance: 0n,
      unlocked: 0n,
      txs: [],
    });
    this.router.onTorStatus((tor) => this.store.set({ tor }));
  }

  get state(): AppState {
    return this.store.get();
  }

  get activity(): ActivityEntry[] {
    return this.router.activity;
  }

  /** scan prefetcher counters of the open wallet's engine (for diagnostics) */
  get scanStats(): { hits: number; misses: number; prefetched: number } | null {
    return this.wallet ? { ...this.wallet.worker.prefetch.stats } : null;
  }

  /** wallet engines (workers) currently running, for diagnostics */
  get engines(): number {
    return WalletWorker.live;
  }

  // ------------------------------------------------------------ startup --

  async boot(): Promise<void> {
    if (!this.state.secureContext || !crypto?.subtle) {
      this.store.set({ phase: 'welcome', bootError: 'This page must be opened from a secure context (https://, http://localhost or a .onion address) so wallet data can be encrypted.' });
      return;
    }
    // Relays this site publishes (relays.json) come first, then the public
    // ones built into the wallet. Nothing needs to run on the user's machine.
    const siteRelays = await loadSiteRelays();
    this.#defaultRelays = [...new Set([...siteRelays, ...BUILTIN_RELAYS])];
    this.router.configure({ relays: this.#effectiveRelays() });
    const wallets = await Vault.list();
    this.store.set({ wallets, phase: wallets.length ? 'unlock' : 'welcome', tor: this.router.torStatus, relays: this.#effectiveRelays(), defaultRelays: this.#defaultRelays });
    // Warm up: load the wallet engine and connect to Tor while the user types.
    this.#ensureWorker();
    void this.#startTor().catch(() => {});
  }

  /**
   * Start the in-page Tor client. Browsers that already send everything over
   * Tor (Tor Browser, Brave's Tor windows) block WebRTC, which the public
   * gateways need; there we use the browser's own Tor connection instead,
   * once a probe has proven it is really there.
   */
  #startTor(): Promise<void> {
    if (!this.#torStart) {
      this.#torStart = (async () => {
        const relays = parseRelayList(this.#effectiveRelays());
        const webrtc = typeof RTCPeerConnection !== 'undefined';
        const usable = relays.some((r) => r.kind === 'bridge' || (r.kind === 'gateway' && webrtc));
        if (usable) {
          try {
            await this.router.startTor();
            return;
          } catch (e) {
            if (!(await this.#tryBrowserTor())) throw e;
            return;
          }
        }
        if (!(await this.#tryBrowserTor())) {
          throw new PolicyError(webrtc ? 'No usable Tor relay configured.' : 'This browser blocks WebRTC, which the default Tor relays need. Add a WebSocket bridge relay (wss://…) in Settings, or open the wallet in a normal browser.');
        }
      })();
      this.#torStart.catch(() => {
        this.#torStart = null;
      });
    }
    return this.#torStart;
  }

  async #tryBrowserTor(): Promise<boolean> {
    // Only a fallback for when the in-page Tor client can't run (e.g. Tor
    // Browser, which disables the WebRTC the public relays need). The probe
    // fetches an .onion URL: Chromium- and Firefox-based browsers refuse to
    // resolve .onion names (RFC 7686), so in a normal browser it fails locally
    // without any DNS query. Other engines are only probed without WebRTC.
    const ua = navigator.userAgent;
    const blocksOnionDns = /Firefox\/|Chrome\/|Chromium\//.test(ua);
    if (!blocksOnionDns && typeof RTCPeerConnection !== 'undefined') return false;
    if (!(await NetRouter.probeBrowserTor())) return false;
    this.router.configure({ browserTor: true });
    this.store.set({ tor: this.router.torStatus });
    return true;
  }

  get browserTor(): boolean {
    return !!this.router.settings.browserTor;
  }

  #ensureWorker(): WalletWorker {
    if (!this.#worker) {
      // scan prefetching can be switched off for comparisons: localStorage xtw-prefetch=off
      let prefetch = true;
      try {
        prefetch = localStorage.getItem('xtw-prefetch') !== 'off';
      } catch { /* no storage */ }
      this.#worker = new WalletWorker(this.router, './wallet.worker.js', { prefetch });
    }
    return this.#worker;
  }

  go(phase: AppState['phase']): void {
    this.store.set({ phase });
  }

  // ------------------------------------------------- create/restore/unlock --

  async createWallet(name: string, network: Network, password: string): Promise<string> {
    const worker = this.#ensureWorker();
    // a new wallet has no history: start scanning just before "now"
    const restoreHeight = estimateHeightAt(network, new Date(), 1);
    const wallet = await Wallet.create(worker, { network, password, restoreHeight });
    this.#pendingCreate = { wallet, name: name.trim() || 'My wallet', network, password };
    return wallet.getSeed();
  }

  async finishCreate(): Promise<void> {
    const p = this.#pendingCreate;
    if (!p) throw new Error('Nothing to finish');
    this.#pendingCreate = null;
    await this.#storeAndEnter(p.wallet, p.name, p.network, p.password, 'created');
  }

  async cancelCreate(): Promise<void> {
    await this.#pendingCreate?.wallet.close();
    this.#pendingCreate = null;
  }

  async restoreWallet(opts: { name: string; network: Network; password: string; seed: string; date?: string; height?: number }): Promise<void> {
    const words = opts.seed.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length !== 25) throw new Error(`A Monero seed has 25 words (you entered ${words.length})`);
    let restoreHeight = 0;
    if (opts.height !== undefined && Number.isFinite(opts.height)) restoreHeight = Math.max(0, Math.floor(opts.height));
    else if (opts.date) restoreHeight = estimateHeightAt(opts.network, new Date(`${opts.date}T00:00:00Z`), 14);
    const worker = this.#ensureWorker();
    const wallet = await Wallet.create(worker, { network: opts.network, password: opts.password, seed: words.join(' '), restoreHeight });
    await this.#storeAndEnter(wallet, opts.name.trim() || 'Restored wallet', opts.network, opts.password, 'restored');
  }

  async #storeAndEnter(wallet: Wallet, name: string, network: Network, password: string, origin: 'created' | 'restored'): Promise<void> {
    const data = await wallet.getData();
    const primaryAddress = await wallet.getPrimaryAddress();
    const id = crypto.randomUUID();
    const key = await Vault.create({ id, name, network, origin }, password, { ...data, primaryAddress });
    const wallets = await Vault.list();
    const meta = wallets.find((w) => w.id === id)!;
    this.store.set({ wallets });
    await this.#enter(wallet, meta, key);
  }

  async unlock(id: string, password: string): Promise<void> {
    await this.#retiring.get(id); // a wallet that was just closed may still be saving
    const unlocked = await Vault.unlock(id, password);
    await this.#open(unlocked, password);
  }

  /**
   * Open another wallet in this tab. Each wallet has its own password; a
   * wrong one leaves the open wallet as it is.
   */
  async switchWallet(id: string, password: string): Promise<void> {
    if (this.state.meta?.id === id) return;
    await this.#retiring.get(id);
    const unlocked = await Vault.unlock(id, password);
    void this.#detach(true);
    await this.#open(unlocked, password);
  }

  /** Close the open wallet (saved in the background) and go to create/restore. */
  addWallet(): void {
    void this.#detach(true);
    this.store.set({ phase: 'welcome' });
  }

  async #open({ key, payload, meta }: Awaited<ReturnType<typeof Vault.unlock>>, password: string): Promise<void> {
    this.store.set({ phase: 'opening', opening: meta.name, openError: undefined });
    try {
      const worker = this.#ensureWorker();
      const wallet = await Wallet.open(worker, { network: meta.network, password, keys: payload.keys, cache: payload.cache });
      await this.#enter(wallet, meta, key);
    } catch (e) {
      this.store.set({ phase: 'unlock', openError: `Could not open ${meta.name}: ${msg(e)}` });
      throw e;
    }
  }

  async #enter(wallet: Wallet, meta: VaultMeta, key: CryptoKey): Promise<void> {
    this.wallet = wallet;
    this.#key = key;
    // ask the browser not to evict the (encrypted) wallet data under storage pressure
    void navigator.storage?.persist?.().catch(() => false);
    await wallet.listen({
      // a closed wallet may still report while it winds down: ignore it
      onProgress: (p) => this.wallet === wallet && this.store.set({ sync: { ...this.state.sync, state: 'syncing', height: p.height, target: p.endHeight, percent: Math.min(100, p.percent * 100) } }),
      onBalances: (balance, unlocked) => this.wallet === wallet && this.store.set({ balance, unlocked }),
    });
    const address = await wallet.getPrimaryAddress();
    this.store.set({ phase: 'wallet', meta, address, sync: { state: 'idle', height: await wallet.getHeight(), target: 0, percent: 0 } });
    try {
      await this.#refreshViews();
      // have a fresh receive address ready (no network needed)
      if (!this.state.receive) this.store.set({ receive: await wallet.createSubaddress() });
    } catch (e) {
      console.warn('could not load wallet history yet:', msg(e));
    }
    void this.connect();
  }

  /**
   * Lock: the wallet screen closes at once. The wallet's engine is shut down
   * in the background (see #detach), so this never waits for a running scan.
   */
  async lock(): Promise<void> {
    void this.#detach(true).then(() => {
      if (!this.wallet) this.#ensureWorker(); // warm up an engine for the next unlock
    });
    this.store.set({ phase: 'unlock' });
    this.store.set({ wallets: await Vault.list() });
  }

  /**
   * Take the open wallet out of the app right away (state cleared, timers and
   * connection attempts cancelled, fresh Tor circuits for whatever comes next)
   * and retire its engine. Resolves when the engine is gone.
   */
  #detach(save: boolean): Promise<void> {
    const w = this.wallet;
    const meta = this.state.meta;
    const key = this.#key;
    const address = this.state.address ?? '';
    const syncing = this.#syncing;
    this.#connectSeq++;
    this.#stopTimers();
    this.#haltSync = true;
    this.#paused = false; // a pause belonged to the closed wallet's send or password change
    this.wallet = null;
    this.#key = null;
    this.#primary = null;
    this.#witnesses = [];
    this.#syncing = null;
    this.#failures = 0;
    this.#verifiedUpTo = 0;
    this.#pendingVerify = false;
    this.#lastSave = 0;
    this.router.newIdentity(); // a new session uses new, unlinkable Tor circuits
    this.store.set({
      meta: undefined, address: undefined, receive: undefined, balance: 0n, unlocked: 0n, txs: [],
      conn: { status: 'idle', message: '', witnesses: [] }, sync: { state: 'idle', height: 0, target: 0, percent: 0 },
    });
    if (!w) return Promise.resolve();
    if (this.#worker === w.worker) this.#worker = null; // the next wallet gets a fresh engine
    const done = this.#retire(w, save && key && meta ? { key, meta, address } : null, syncing);
    if (meta) {
      this.#retiring.set(meta.id, done);
      void done.finally(() => {
        if (this.#retiring.get(meta.id) === done) this.#retiring.delete(meta.id);
      });
    }
    return done;
  }

  /**
   * Shut down a closed wallet's engine: cut its network access (a scan still
   * winding down can't send anything more), stop the scan, save what it
   * scanned so far, then terminate the worker, which wipes its memory (keys
   * included). If the scan doesn't stop in time the save is skipped; the
   * wallet then resumes from its last checkpoint (at most CHECKPOINT_MS of
   * scanning is lost).
   */
  async #retire(w: Wallet, save: { key: CryptoKey; meta: VaultMeta; address: string } | null, syncing: Promise<void> | null): Promise<void> {
    w.worker.cutNetwork();
    void w.stopSync().catch(() => {});
    try {
      const stopped = await settlesWithin(syncing ?? Promise.resolve(), RETIRE_WAIT_MS);
      if (stopped && save) {
        const data = await Promise.race([w.getData(), new Promise<null>((r) => setTimeout(() => r(null), RETIRE_WAIT_MS))]);
        if (data) await Vault.save(save.meta.id, save.key, { ...data, primaryAddress: save.address });
      }
    } catch (e) {
      console.warn('could not save the wallet while closing it:', msg(e));
    } finally {
      w.closed = true;
      w.worker.terminate();
    }
  }

  async revealSeed(password: string): Promise<string> {
    const meta = this.state.meta;
    if (!meta || !this.wallet) throw new Error('No wallet open');
    await Vault.unlock(meta.id, password); // verifies the password
    return this.wallet.getSeed();
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    const meta = this.state.meta;
    if (!meta || !this.wallet) throw new Error('No wallet open');
    await Vault.unlock(meta.id, oldPassword);
    await this.#pauseSync(async () => {
      await this.wallet!.changePassword(oldPassword, newPassword);
      const data = await this.wallet!.getData();
      this.#key = await Vault.rekey(meta.id, newPassword, { ...data, primaryAddress: this.state.address ?? '' });
    });
  }

  async deleteWallet(id: string): Promise<void> {
    if (this.state.meta?.id === id) await this.#detach(false);
    await this.#retiring.get(id); // never let a background save bring it back
    await Vault.remove(id);
    const wallets = await Vault.list();
    this.store.set({ wallets, phase: wallets.length ? 'unlock' : 'welcome' });
  }

  async renameWallet(id: string, name: string): Promise<void> {
    const clean = name.trim();
    if (!clean) throw new Error('Enter a name');
    await Vault.rename(id, clean);
    const wallets = await Vault.list();
    const meta = this.state.meta?.id === id ? { ...this.state.meta, name: clean } : this.state.meta;
    this.store.set({ wallets, meta });
  }

  async #save(): Promise<void> {
    const w = this.wallet;
    const meta = this.state.meta;
    if (!w || !this.#key || !meta) return;
    const data = await w.getData();
    await Vault.save(meta.id, this.#key, { ...data, primaryAddress: this.state.address ?? '' });
    this.#lastSave = Date.now();
  }

  /** Persist soon, e.g. when the tab is hidden (best effort). */
  saveSoon(): void {
    if (this.wallet && !this.#syncing && Date.now() - this.#lastSave > 30_000) void this.#save().catch(() => {});
  }

  // ---------------------------------------------------------- connection --

  #setConn(patch: Partial<ConnState>) {
    this.store.set({ conn: { ...this.state.conn, ...patch } });
  }

  async #candidateNodes(network: Network): Promise<string[]> {
    const cached = this.settings.nodeLists[network];
    let nodes = cached?.nodes;
    let source = cached?.source ?? 'cache';
    // lists cached before CORS info was recorded can't be used for browser-Tor mode
    const stale = this.browserTor && !!cached && !cached.nodes.some((n) => n.cors !== undefined);
    if (!cached || stale || Date.now() - cached.at > NODE_LIST_TTL_MS) {
      try {
        this.#setConn({ message: 'Fetching the node list from monero.fail over Tor…' });
        const r = await fetchNodeList(this.router, network);
        nodes = r.nodes;
        source = 'monero.fail';
        this.settings.nodeLists[network] = { at: Date.now(), source, nodes };
        saveSettings(this.settings);
      } catch {
        source = cached ? 'cached monero.fail list' : 'built-in list';
      }
    }
    this.#setConn({ listSource: source });
    // the browser's own Tor can only call nodes that allow cross-origin requests
    const corsOnly = this.browserTor;
    const ranked = rankNodes(nodes ?? [], { allowClearnet: this.settings.allowClearnetNodes, corsOnly }).map((n) => n.url);
    const builtin = corsOnly ? [] : builtinNodes(network).map((n) => n.url);
    return [...new Set([...ranked, ...builtin])];
  }

  /** (Re)connect: choose a node, verify it against independent nodes, then sync. */
  async connect(): Promise<void> {
    const wallet = this.wallet;
    const meta = this.state.meta;
    if (!wallet || !meta) return;
    const seq = ++this.#connectSeq;
    const stale = () => seq !== this.#connectSeq || this.wallet !== wallet;
    this.#stopTimers();
    if (this.#syncing) {
      this.#haltSync = true;
      await wallet.stopSync().catch(() => {});
      await this.#syncing.catch(() => {});
    }
    const network = meta.network;
    const custom: CustomNode | undefined = this.settings.nodeMode === 'custom' ? this.settings.customNodes[network] : undefined;
    this.#setConn({ status: 'connecting', message: 'Connecting to Tor…', node: undefined, verify: undefined, witnesses: [] });
    try {
      let customAddr = null;
      if (custom) {
        customAddr = parseNodeUrl(custom.url, NETWORKS[network].defaultRpcPort);
      }
      // only the node the user chose may be reached directly
      this.router.configure({ localNodes: customAddr && (customAddr.kind === 'local' || customAddr.kind === 'lan') ? [customAddr.url] : [] });
      const ownNode = !!customAddr && (customAddr.kind === 'local' || customAddr.kind === 'lan');
      let torOk = true;
      try {
        await this.#startTor();
      } catch (e) {
        torOk = false;
        if (!ownNode) {
          const m = msg(e);
          throw new Error(/[.!]$/.test(m) ? m : `${m}. Check the Tor relays in Settings.`);
        }
      }
      if (stale()) return;

      let primary: ProbeResult | null = null;
      let witnesses: ProbeResult[] = [];
      let verify: VerifyResult | undefined;
      if (customAddr) {
        this.#setConn({ message: `Contacting your node ${shortHost(customAddr)}…` });
        const p = await probeNode(this.router, customAddr.url, network, { username: custom!.username, password: custom!.password });
        if (!p.ok) throw new Error(`${shortHost(customAddr)}: ${p.error}`);
        primary = p;
        if (torOk) {
          this.#setConn({ message: 'Finding independent nodes to cross-check with…' });
          const cands = (await this.#candidateNodes(network)).filter((u) => u !== p.url);
          witnesses = await findHealthyNodes(this.router, cands, network, 2, 3);
          if (stale()) return;
          if (witnesses.length) verify = await verifyChain(this.router, p, witnesses);
          // a remote node that contradicts the network is never used; your own node gets a warning
          if (verify && !ownNode && verify.disagree.length > verify.agree.length) {
            throw new PolicyError(`${shortHost(customAddr)} ${verify.reason}. Refusing to use it — choose another node.`);
          }
        }
      } else {
        const cands = await this.#candidateNodes(network);
        if (stale()) return;
        let probed = 0;
        this.#setConn({ message: 'Looking for healthy .onion nodes…' });
        const healthy = await findHealthyNodes(this.router, cands, network, 4, 4, () => {
          probed++;
          if (!stale()) this.#setConn({ message: `Looking for healthy .onion nodes… (${probed} checked)` });
        });
        if (stale()) return;
        if (!healthy.length) throw new Error('No reachable nodes right now. Will retry shortly.');
        this.#setConn({ message: 'Cross-checking the blockchain with independent nodes…' });
        let fallback: { p: ProbeResult; w: ProbeResult[]; v: VerifyResult } | null = null;
        for (const candidate of healthy) {
          const others = healthy.filter((h) => h !== candidate);
          const v = await verifyChain(this.router, candidate, others);
          if (stale()) return;
          if (v.ok) {
            primary = candidate;
            witnesses = others;
            verify = v;
            break;
          }
          if (!v.disagree.length && !fallback) fallback = { p: candidate, w: others, v };
        }
        if (!primary && fallback) ({ p: primary, w: witnesses, v: verify } = fallback);
        if (!primary) throw new Error('The nodes found disagree about the blockchain, so none can be trusted. Will retry with other nodes.');
      }

      await wallet.setDaemon(primary.url, { username: custom?.username, password: custom?.password, trusted: ownNode && !!custom?.trusted });
      if (stale()) return;
      if ((await wallet.getHeight()) <= 1) {
        // First sync. A wallet created here has no history before its creation
        // time: start scanning at the block from then (with a margin) instead
        // of the clock-based guess. Never start above the real chain either.
        const chainHeight = Math.min(primary.info!.height, ...witnesses.map((w) => w.info?.height ?? Infinity));
        const current = await wallet.getRestoreHeight();
        let target = Math.min(current, chainHeight - 10);
        if (meta.origin === 'created') {
          const blocksSince = Math.ceil((Date.now() - meta.createdAt) / 1000 / BLOCK_TIME_S);
          target = Math.max(0, chainHeight - blocksSince - 60);
        }
        if (target !== current) await wallet.setRestoreHeight(target);
      }
      this.#primary = primary;
      this.#witnesses = witnesses;
      this.#lastVerify = Date.now();
      this.#failures = 0;
      this.#setConn({
        status: 'connected',
        message: verify?.ok ? 'Connected and verified' : verify ? `Connected, but: ${verify.reason}` : 'Connected (not cross-checked: Tor unavailable)',
        node: { url: primary.url, kind: parseNodeUrl(primary.url).kind, height: primary.info!.height, latencyMs: primary.info!.latencyMs, custom: !!custom },
        verify,
        witnesses: witnesses.map((w) => w.url),
      });
      this.#scheduleSync(0);
    } catch (e) {
      if (stale()) return;
      this.#setConn({ status: 'error', message: msg(e) });
      this.#retryTimer = setTimeout(() => void this.connect(), e instanceof PolicyError ? 120_000 : 30_000);
    }
  }

  // ----------------------------------------------------------------- sync --

  #stopTimers() {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    if (this.#syncTimer) clearTimeout(this.#syncTimer);
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#retryTimer = null;
    this.#syncTimer = null;
    this.#pollTimer = null;
  }

  #scheduleSync(delayMs: number) {
    if (this.#syncTimer) clearTimeout(this.#syncTimer);
    this.#syncTimer = setTimeout(() => void this.syncNow(), delayMs);
    // Notice new blocks (confirmations, incoming payments) within seconds
    // instead of at the next scheduled sync. The pace is the same whatever the
    // wallet is doing, so it tells the node nothing (e.g. about a payment just sent).
    if (!this.#pollTimer) this.#pollTimer = setInterval(() => void this.#pollNewBlock(), NEW_BLOCK_POLL_MS);
  }

  async #pollNewBlock(): Promise<void> {
    const primary = this.#primary;
    const wallet = this.wallet;
    if (!primary || !wallet || this.#polling || this.#syncing || this.#paused || this.state.conn.status !== 'connected') return;
    this.#polling = true;
    try {
      const custom = this.settings.nodeMode === 'custom' ? this.settings.customNodes[this.state.meta!.network] : undefined;
      const own = custom && parseNodeUrl(custom.url).url === parseNodeUrl(primary.url).url ? custom : undefined;
      const height = await new DaemonClient(this.router, primary.url, { username: own?.username, password: own?.password, timeoutMs: 30_000 }).getHeight();
      if (this.wallet === wallet && this.#primary === primary && !this.#syncing && height > this.state.sync.height) {
        if (this.#syncTimer) clearTimeout(this.#syncTimer);
        this.#syncTimer = null;
        void this.syncNow();
      }
    } catch {
      /* the next scheduled sync notices real problems */
    } finally {
      this.#polling = false;
    }
  }

  async syncNow(): Promise<void> {
    if (!this.wallet || this.#paused || this.#syncing || this.state.conn.status !== 'connected') return;
    const wallet = this.wallet;
    const alive = () => this.wallet === wallet;
    this.#haltSync = false;
    const run = (async () => {
      this.store.set({ sync: { ...this.state.sync, state: 'syncing', error: undefined } });
      try {
        let receivedMoney = false;
        let blocksFetched = 0;
        // A long scan pauses every few minutes to save what it has scanned,
        // so locking, switching wallets or closing the tab loses little work.
        for (;;) {
          let checkpoint = false;
          const from = this.state.sync.height;
          const startedAt = Date.now();
          const timer = setInterval(() => {
            if (checkpoint || Date.now() - Math.max(this.#lastSave, startedAt) < CHECKPOINT_MS) return;
            if (this.state.sync.height - from < CHECKPOINT_MIN_BLOCKS) return;
            checkpoint = true;
            void wallet.stopSync().catch(() => {});
          }, 15_000);
          let result;
          try {
            result = await wallet.sync();
          } finally {
            clearInterval(timer);
          }
          if (!alive()) return;
          receivedMoney ||= result.receivedMoney;
          blocksFetched += result.blocksFetched;
          if (!checkpoint || this.#haltSync) break;
          // stopped for a checkpoint (blocksFetched stays 0 while wallet2 only
          // downloads block hashes, so the height decides if it's done)
          const tip = Math.max(this.state.sync.target, this.#primary?.info?.height ?? 0);
          if ((await wallet.getHeight()) >= tip) break;
          await this.#save();
          if (!alive() || this.#haltSync) return;
          await this.#refreshViews(); // show what was found so far
        }
        this.#failures = 0;
        if (receivedMoney) this.#pendingVerify = true;
        // stopped early for something else (reconnect, send…): be quick
        const halted = this.#haltSync;
        await this.#refreshViews(!halted);
        // persist when money moved, or periodically while new blocks arrive
        if (receivedMoney || (blocksFetched > 0 && Date.now() - this.#lastSave > SAVE_EVERY_MS)) await this.#save();
        if (!alive()) return;
        const height = await wallet.getHeight();
        const tip = Math.max(this.state.sync.target, this.#primary?.info?.height ?? 0);
        if (halted && height < tip) {
          this.store.set({ sync: { ...this.state.sync, state: 'idle' } }); // not up to date yet: resumes later
          return;
        }
        this.store.set({ sync: { state: 'synced', height, target: height, percent: 100, lastAt: Date.now() } });
        if (halted) return;
        if (this.#pendingVerify) await this.#verifyIncoming();
        else if (Date.now() - this.#lastVerify > VERIFY_EVERY_MS) await this.#reverify();
      } catch (e) {
        if (!alive()) return;
        this.#failures++;
        this.store.set({ sync: { ...this.state.sync, state: 'error', error: msg(e) } });
        if (this.#failures >= 3) {
          this.#failures = 0;
          setTimeout(() => void this.connect(), 0); // try another node
        }
      }
    })();
    this.#syncing = run;
    try {
      await run;
    } finally {
      if (this.#syncing === run) this.#syncing = null;
    }
    if (!this.#paused && alive() && this.state.conn.status === 'connected') {
      const jitter = Math.floor(Math.random() * SYNC_BASE_MS);
      this.#scheduleSync(this.state.sync.state === 'error' ? 15_000 : SYNC_BASE_MS + jitter);
    }
  }

  async #reverify(atHeight?: number): Promise<VerifyResult | null> {
    const primary = this.#primary;
    if (!primary || !this.#witnesses.length) return null;
    const fresh = await probeNode(this.router, primary.url, this.state.meta!.network);
    const wit = await Promise.all(this.#witnesses.map((w) => probeNode(this.router, w.url, this.state.meta!.network)));
    const v = await verifyChain(this.router, fresh, wit, atHeight);
    this.#lastVerify = Date.now();
    this.#setConn({ verify: v, message: v.ok ? 'Connected and verified' : `Warning: ${v.reason}` });
    if (!v.ok && v.disagree.length && !this.state.conn.node?.custom) void this.connect();
    return v;
  }

  /**
   * New money arrived: check the block that contains it against independent
   * nodes right away, so a node inventing a payment is caught immediately.
   */
  async #verifyIncoming(): Promise<void> {
    const heights = this.state.txs.filter((t) => t.direction === 'in' && t.height !== undefined && t.height > this.#verifiedUpTo).map((t) => t.height!);
    const target = heights.length ? Math.max(...heights) : undefined;
    const v = await this.#reverify(target);
    if (v) this.#pendingVerify = false;
    if (v?.ok && target !== undefined && v.height >= target) this.#verifiedUpTo = target;
    if (v && !v.ok && v.disagree.length) {
      this.store.set({ sync: { ...this.state.sync, error: 'A recent payment could not be confirmed by independent nodes' } });
    }
  }

  /** Run fn with background sync stopped (wallet2 can't do two network calls at once). */
  async #pauseSync<T>(fn: () => Promise<T>): Promise<T> {
    this.#paused = true;
    if (this.#syncTimer) clearTimeout(this.#syncTimer);
    try {
      if (this.#syncing) {
        this.#haltSync = true;
        await this.wallet?.stopSync().catch(() => {});
        await this.#syncing.catch(() => {});
      }
      return await fn();
    } finally {
      this.#paused = false;
      if (this.wallet && this.state.conn.status === 'connected') this.#scheduleSync(SYNC_BASE_MS);
    }
  }

  async #refreshViews(includePool = false): Promise<void> {
    const w = this.wallet;
    if (!w) return;
    const [{ balance, unlocked }, txs, subs] = await Promise.all([w.getBalances(), w.getTxs(includePool), w.getSubaddresses()]);
    const fresh = subs.filter((s) => s.index > 0 && !s.used).sort((a, b) => b.index - a.index)[0];
    this.store.set({ balance, unlocked, txs, receive: fresh ?? this.state.receive });
  }

  async receiveAddress(forceNew = false): Promise<SubaddressView> {
    const w = this.wallet;
    if (!w) throw new Error('No wallet open');
    if (!forceNew && this.state.receive && !this.state.receive.used) return this.state.receive;
    const s = await w.createSubaddress();
    this.store.set({ receive: s });
    void this.#save().catch(() => {});
    return s;
  }

  // ----------------------------------------------------------------- send --

  async validateAddress(address: string): Promise<void> {
    const meta = this.state.meta;
    if (!meta) throw new Error('No wallet open');
    try {
      await Wallet.validateAddress(this.#ensureWorker(), address, meta.network);
    } catch {
      throw new Error(`Not a valid ${NETWORKS[meta.network].label} address`);
    }
  }

  #broadcastNode(): ProbeResult | null {
    const primary = this.#primary;
    if (!primary) return null;
    const kind = parseNodeUrl(primary.url).kind;
    const verified = new Set(this.state.conn.verify?.agree ?? []);
    const others = this.#witnesses.filter((w) => verified.has(w.url) || !this.state.conn.verify);
    const onion = others.find((w) => w.url.includes('.onion'));
    const ownNode = kind === 'local' || kind === 'lan';
    if (ownNode && !this.settings.broadcastOverTor) return primary;
    // Broadcast through a different node than the one that saw our decoy
    // requests, over a fresh circuit, so the two can't be linked.
    return onion ?? others[0] ?? primary;
  }

  /**
   * Build and sign a transaction for review. Speed "standard" lets wallet2
   * choose (its low fee when the pool is quiet, normal when busy); "fast"
   * pays the cheapest fee level that should make the next block, judged from
   * an independent node's transaction pool.
   */
  async prepareSend(address: string, amountInput: string, speed: Speed = 'standard'): Promise<SendReview> {
    const w = this.wallet;
    if (!w) throw new Error('No wallet open');
    if (this.state.conn.status !== 'connected') throw new Error('Not connected to a node yet');
    const addr = address.trim();
    await this.validateAddress(addr);
    const amount = amountInput.trim().toLowerCase() === 'all' ? 'all' : parseXmr(amountInput);
    const loadNode = this.#witnesses[0] ?? this.#primary;
    const load = loadNode ? await new DaemonClient(this.router, loadNode.url).getNetworkLoad().catch(() => null) : null;
    const priority = speed === 'fast' ? (load ? fastPriority(load) : 3) : 0;
    const txs = await this.#pauseSync(() => w.prepareSend(addr, amount, priority));
    const fee = txs.reduce((s, t) => s + t.fee, 0n);
    const total = txs.reduce((s, t) => s + t.amount, 0n);
    const weight = txs.reduce((s, t) => s + t.weight, 0);
    const estimates = (await Promise.all(this.#witnesses.slice(0, 3).map((n) => new DaemonClient(this.router, n.url).getFeeEstimate().catch(() => null))))
      .filter((e): e is FeeEstimate => !!e);
    const feeCheck = checkFee(fee, weight, priority, estimates);
    const b = this.#broadcastNode();
    let eta: string | undefined;
    let fastNotNeeded = false;
    if (load && weight > 0) {
      eta = describeWait(blocksAhead(load, fee / BigInt(weight)));
      fastNotNeeded = speed === 'fast' && blocksAhead(load, load.tiers[0]) === 0;
    }
    return { address: addr, txs, amount: total, fee, feeCheck, broadcastVia: b ? shortHost(b.url) : 'connected node', eta, fastNotNeeded };
  }

  async confirmSend(review: SendReview): Promise<{ hashes: string[]; seenBy: number }> {
    const w = this.wallet;
    const primary = this.#primary;
    if (!w || !primary) throw new Error('Not connected');
    if (review.feeCheck.level === 'block') throw new Error(review.feeCheck.message);
    const bnode = this.#broadcastNode() ?? primary;
    let hashes: string[] = [];
    await this.#pauseSync(async () => {
      if (bnode.url !== primary.url) {
        this.router.rotateIsolation(bnode.url);
        await w.setDaemon(bnode.url);
      }
      try {
        hashes = await w.relay(review.txs.map((t) => t.metadata));
      } finally {
        if (bnode.url !== primary.url) {
          const custom = this.settings.nodeMode === 'custom' ? this.settings.customNodes[this.state.meta!.network] : undefined;
          await w.setDaemon(primary.url, { username: custom?.username, password: custom?.password, trusted: !!custom?.trusted && ['local', 'lan'].includes(parseNodeUrl(primary.url).kind) });
        }
      }
      await this.#refreshViews();
      await this.#save();
    });
    // Confirm the network has it: ask nodes other than the broadcast node.
    const checkers = [primary, ...this.#witnesses].filter((n) => n.url !== bnode.url).slice(0, 2);
    let seenBy = 0;
    for (let i = 0; i < 10 && checkers.length && seenBy === 0; i++) {
      const res = await Promise.all(checkers.map((n) => new DaemonClient(this.router, n.url).getTransactions(hashes).then((r) => r.length > 0).catch(() => false)));
      seenBy = res.filter(Boolean).length;
      if (!seenBy) await new Promise((r) => setTimeout(r, 6000));
    }
    return { hashes, seenBy };
  }

  // ------------------------------------------------------------- settings --

  updateSettings(patch: Partial<Settings>): void {
    this.settings = { ...this.settings, ...patch };
    saveSettings(this.settings);
    this.router.configure({ relays: this.#effectiveRelays(), browserTor: false });
    this.#torStart = null;
    this.store.set({ tor: this.router.torStatus, relays: this.#effectiveRelays() });
  }

  async applyConnectionSettings(patch: Partial<Settings>): Promise<void> {
    this.updateSettings(patch);
    if (this.wallet) await this.connect();
    else void this.#startTor().catch(() => {});
  }
}
