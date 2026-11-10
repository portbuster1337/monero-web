// High-level wallet API on top of the wallet worker.

import type { WalletWorker } from './walletWorker.ts';
import { NETWORKS, type Network } from '../monero/networks.ts';

export interface TxView {
  hash: string;
  direction: 'in' | 'out';
  amount: bigint;        // positive: received, or sent to others (excludes fee/change)
  fee: bigint;
  height?: number;
  timestamp?: number;
  confirmations: number;
  pending: boolean;
  failed: boolean;
  locked: boolean;
  destinations: { address: string; amount: bigint }[];
}

export interface PreparedTx {
  hash: string;
  fee: bigint;
  amount: bigint;
  weight: number;
  metadata: string;
  destination: string;
}

export interface SubaddressView {
  index: number;
  address: string;
  label: string;
  used: boolean;
}

export interface SyncProgress {
  height: number;
  startHeight: number;
  endHeight: number;
  percent: number;
}

export function parseTxs(result: any): TxView[] {
  const out: TxView[] = [];
  for (const block of result?.blocks ?? []) {
    for (const tx of block.txs ?? []) {
      const incoming = (tx.incomingTransfers ?? []).reduce((s: bigint, t: any) => s + BigInt(t.amount ?? 0), 0n);
      const outgoing = tx.outgoingTransfer ? BigInt(tx.outgoingTransfer.amount ?? 0) : 0n;
      const isOut = !!tx.isOutgoing;
      out.push({
        hash: tx.hash,
        direction: isOut ? 'out' : 'in',
        amount: isOut ? outgoing : incoming,
        fee: tx.fee !== undefined && isOut ? BigInt(tx.fee) : 0n,
        height: block.height,
        timestamp: block.timestamp,
        confirmations: tx.numConfirmations ?? 0,
        pending: !tx.isConfirmed,
        failed: !!tx.isFailed,
        locked: !!tx.isLocked,
        destinations: (tx.outgoingTransfer?.destinations ?? []).map((d: any) => ({ address: d.address, amount: BigInt(d.amount ?? 0) })),
      });
    }
  }
  return out.sort((a, b) => (b.height ?? Number.MAX_SAFE_INTEGER) - (a.height ?? Number.MAX_SAFE_INTEGER) || (b.timestamp ?? 0) - (a.timestamp ?? 0));
}

function preparedFromTxSet(txSet: any, destination: string): PreparedTx[] {
  return (txSet?.txs ?? []).map((t: any) => ({
    hash: t.hash,
    fee: BigInt(t.fee ?? 0),
    amount: BigInt(t.outgoingTransfer?.amount ?? t.outgoingAmount ?? 0),
    weight: Number(t.weight ?? t.size ?? 0),
    metadata: t.metadata,
    destination,
  }));
}

export class Wallet {
  readonly id: string;
  readonly network: Network;
  readonly worker: WalletWorker;
  #listenerId: string | null = null;
  #unsubs: (() => void)[] = [];
  closed = false;

  private constructor(worker: WalletWorker, id: string, network: Network) {
    this.worker = worker;
    this.id = id;
    this.network = network;
  }

  static async create(worker: WalletWorker, opts: { network: Network; password: string; seed?: string; restoreHeight?: number; language?: string }): Promise<Wallet> {
    const id = crypto.randomUUID();
    const config: Record<string, unknown> = {
      path: '',
      password: opts.password,
      networkType: NETWORKS[opts.network].networkType,
      proxyToWorker: false,
    };
    if (opts.seed) config.seed = opts.seed.trim().toLowerCase().split(/\s+/).join(' ');
    else config.language = opts.language ?? 'English';
    if (opts.restoreHeight !== undefined && opts.seed) config.restoreHeight = opts.restoreHeight;
    await worker.invoke(id, 'createWalletFull', [config]);
    const wallet = new Wallet(worker, id, opts.network);
    // monero-ts won't take a restore height for random wallets; set it afterwards
    if (opts.restoreHeight !== undefined && !opts.seed) await wallet.setRestoreHeight(opts.restoreHeight);
    return wallet;
  }

  static async open(worker: WalletWorker, opts: { network: Network; password: string; keys: Uint8Array; cache: Uint8Array }): Promise<Wallet> {
    const id = crypto.randomUUID();
    await worker.invoke(id, 'openWalletData', ['', opts.password, NETWORKS[opts.network].networkType, opts.keys, opts.cache, undefined, false]);
    return new Wallet(worker, id, opts.network);
  }

  static async validateAddress(worker: WalletWorker, address: string, network: Network): Promise<void> {
    await worker.invoke(undefined, 'moneroUtilsValidateAddress', [address.trim(), NETWORKS[network].networkType]);
  }

  #call<T = any>(fn: string, args: unknown[] = []): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Wallet is locked'));
    return this.worker.invoke<T>(this.id, fn, args);
  }

  getSeed(): Promise<string> {
    return this.#call('getSeed');
  }

  getPrimaryAddress(): Promise<string> {
    return this.#call('getAddress', [0, 0]);
  }

  getHeight(): Promise<number> {
    return this.#call('getHeight');
  }

  getRestoreHeight(): Promise<number> {
    return this.#call('getRestoreHeight');
  }

  setRestoreHeight(height: number): Promise<void> {
    return this.#call('setRestoreHeight', [Math.max(0, Math.floor(height))]);
  }

  async setDaemon(url: string | null, opts: { username?: string; password?: string; trusted?: boolean } = {}): Promise<void> {
    const conn = url ? { uri: url, username: opts.username, password: opts.password, rejectUnauthorized: true, proxyToWorker: false } : undefined;
    await this.#call('setDaemonConnection', [conn, !!opts.trusted]);
  }

  async listen(handlers: { onProgress?: (p: SyncProgress) => void; onBalances?: (b: bigint, u: bigint) => void; onNewBlock?: (h: number) => void }): Promise<void> {
    if (this.#listenerId) return;
    const lid = crypto.randomUUID();
    this.#listenerId = lid;
    this.#unsubs.push(
      this.worker.on(this.id, `onSyncProgress_${lid}`, (height, startHeight, endHeight, percent) => handlers.onProgress?.({ height, startHeight, endHeight, percent })),
      this.worker.on(this.id, `onBalancesChanged_${lid}`, (b, u) => handlers.onBalances?.(BigInt(b), BigInt(u))),
      this.worker.on(this.id, `onNewBlock_${lid}`, (h) => handlers.onNewBlock?.(h)),
      this.worker.on(this.id, `onOutputReceived_${lid}`, () => {}),
      this.worker.on(this.id, `onOutputSpent_${lid}`, () => {}),
    );
    await this.#call('addListener', [lid]);
  }

  async sync(): Promise<{ blocksFetched: number; receivedMoney: boolean }> {
    const r = await this.#call<any>('sync', [undefined, false]);
    return { blocksFetched: r?.numBlocksFetched ?? 0, receivedMoney: !!r?.receivedMoney };
  }

  stopSync(): Promise<void> {
    return this.#call('stopSyncing');
  }

  async getBalances(): Promise<{ balance: bigint; unlocked: bigint }> {
    const [b, u] = await Promise.all([this.#call<string>('getBalance', [0]), this.#call<string>('getUnlockedBalance', [0])]);
    return { balance: BigInt(b), unlocked: BigInt(u) };
  }

  /**
   * Transactions from the wallet's local state. Unconfirmed *incoming* txs
   * need a pool query to the node, so they are only included when
   * `includePool` is set (call that only while connected and not syncing).
   */
  async getTxs(includePool = false): Promise<TxView[]> {
    const confirmed = parseTxs(await this.#call('getTxs', [{ txs: [{ isConfirmed: true }] }]));
    let unconfirmed: TxView[] | null = null;
    if (includePool) {
      unconfirmed = await this.#call('getTxs', [{ txs: [{ isConfirmed: false }] }]).then(parseTxs).catch(() => null);
    }
    if (!unconfirmed) {
      // our own pending/failed outgoing txs only: a purely local query
      // (monero-cpp decides whether to query the pool from the transfer query)
      const blocks = await this.#call<any[]>('getTransfers', [{ txs: [{ isConfirmed: false, transferQuery: { isIncoming: false } }] }]);
      unconfirmed = parseTxs({ blocks });
    }
    const byHash = new Map<string, TxView>();
    for (const tx of [...confirmed, ...unconfirmed]) {
      const prev = byHash.get(tx.hash);
      if (!prev || (tx.direction === 'out' && prev.direction === 'in')) byHash.set(tx.hash, tx);
    }
    return [...byHash.values()].sort((a, b) => (b.height ?? Number.MAX_SAFE_INTEGER) - (a.height ?? Number.MAX_SAFE_INTEGER) || (b.timestamp ?? 0) - (a.timestamp ?? 0));
  }

  async getSubaddresses(): Promise<SubaddressView[]> {
    const list = await this.#call<any[]>('getSubaddresses', [0]);
    return list.map((s) => ({ index: s.index, address: s.address, label: s.label ?? '', used: !!s.isUsed }));
  }

  async createSubaddress(label = ''): Promise<SubaddressView> {
    const s = await this.#call<any>('createSubaddress', [0, label]);
    return { index: s.index, address: s.address, label: s.label ?? '', used: false };
  }

  /** Build and sign (but do not broadcast) a transaction. */
  async prepareSend(address: string, amount: bigint | 'all', priority = 0): Promise<PreparedTx[]> {
    if (amount === 'all') {
      const sets = await this.#call<any[]>('sweepUnlocked', [{ accountIndex: 0, address, relay: false, priority }]);
      return sets.flatMap((s) => preparedFromTxSet(s, address));
    }
    const set = await this.#call<any>('createTxs', [{ accountIndex: 0, destinations: [{ address, amount: amount.toString() }], relay: false, priority }]);
    return preparedFromTxSet(set, address);
  }

  relay(metadata: string[]): Promise<string[]> {
    return this.#call('relayTxs', [metadata]);
  }

  async getData(): Promise<{ keys: Uint8Array; cache: Uint8Array }> {
    const [keys, cache] = await this.#call<Uint8Array[]>('getData');
    return { keys: new Uint8Array(keys), cache: new Uint8Array(cache) };
  }

  changePassword(oldPassword: string, newPassword: string): Promise<void> {
    return this.#call('changePassword', [oldPassword, newPassword]);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const u of this.#unsubs) u();
    await this.worker.invoke(this.id, 'close', [false]).catch(() => {});
  }
}
