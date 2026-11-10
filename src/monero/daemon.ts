// Small monerod RPC client that goes through the NetRouter (so through Tor).

import type { NetRouter } from '../net/router.ts';

export interface DaemonInfo {
  height: number;
  topBlockHash: string;
  nettype: string;
  synchronized: boolean;
  status: string;
  restricted: boolean;
  untrusted: boolean;
  busySyncing: boolean;
  targetHeight: number;
  version: string;
  txPoolSize: number;
  latencyMs: number;
}

export interface FeeEstimate {
  fee: bigint;          // atomic units per byte (per weight unit)
  fees: bigint[];       // per priority level, if provided
  quantizationMask: bigint;
}

export class RpcError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

const dec = new TextDecoder();

export interface DaemonClientOptions {
  isolation?: string;
  username?: string;
  password?: string;
  timeoutMs?: number;
}

export class DaemonClient {
  readonly url: string;
  readonly router: NetRouter;
  readonly opts: DaemonClientOptions;

  constructor(router: NetRouter, url: string, opts: DaemonClientOptions = {}) {
    this.router = router;
    this.url = url.replace(/\/+$/, '');
    this.opts = opts;
  }

  async #post(path: string, payload: unknown, purpose: string): Promise<{ json: any; ms: number }> {
    const t0 = Date.now();
    const res = await this.router.request({
      url: `${this.url}${path}`,
      method: 'POST',
      body: JSON.stringify(payload),
      isolation: this.opts.isolation,
      username: this.opts.username,
      password: this.opts.password,
      timeoutMs: this.opts.timeoutMs ?? 90_000,
      purpose,
    });
    if (res.status !== 200) throw new RpcError(`${path}: HTTP ${res.status} ${res.statusText}`, res.status);
    let json: any;
    try {
      json = JSON.parse(dec.decode(res.body));
    } catch {
      throw new RpcError(`${path}: invalid JSON response`);
    }
    return { json, ms: Date.now() - t0 };
  }

  async jsonRpc<T = any>(method: string, params?: unknown, purpose = method): Promise<T> {
    const { json } = await this.#post('/json_rpc', { jsonrpc: '2.0', id: '0', method, params }, purpose);
    if (json.error) throw new RpcError(`${method}: ${json.error.message}`, json.error.code);
    return json.result as T;
  }

  async other<T = any>(path: string, body: unknown = {}, purpose = path): Promise<T> {
    const { json } = await this.#post(path, body, purpose);
    return json as T;
  }

  async getInfo(): Promise<DaemonInfo> {
    const { json, ms } = await this.#post('/json_rpc', { jsonrpc: '2.0', id: '0', method: 'get_info' }, 'get_info');
    if (json.error) throw new RpcError(`get_info: ${json.error.message}`, json.error.code);
    const r = json.result ?? {};
    if (typeof r.height !== 'number' || typeof r.top_block_hash !== 'string') throw new RpcError('get_info: malformed response');
    return {
      height: r.height,
      topBlockHash: r.top_block_hash,
      nettype: r.nettype ?? (r.stagenet ? 'stagenet' : r.testnet ? 'testnet' : r.mainnet ? 'mainnet' : 'unknown'),
      synchronized: !!r.synchronized,
      status: r.status,
      restricted: !!r.restricted,
      untrusted: !!r.untrusted,
      busySyncing: !!r.busy_syncing,
      targetHeight: r.target_height ?? 0,
      version: r.version ?? '',
      txPoolSize: r.tx_pool_size ?? 0,
      latencyMs: ms,
    };
  }

  async getBlockHash(height: number): Promise<string> {
    const r = await this.jsonRpc<{ block_header: { hash: string; height: number } }>('get_block_header_by_height', { height }, 'verify chain');
    if (r.block_header?.height !== height || !/^[0-9a-f]{64}$/.test(r.block_header?.hash ?? '')) throw new RpcError('get_block_header_by_height: malformed response');
    return r.block_header.hash;
  }

  async getFeeEstimate(): Promise<FeeEstimate> {
    const r = await this.jsonRpc<{ fee: number; fees?: number[]; quantization_mask?: number; status: string }>('get_fee_estimate', {}, 'fee check');
    return {
      fee: BigInt(r.fee),
      fees: (r.fees ?? []).map((f) => BigInt(f)),
      quantizationMask: BigInt(r.quantization_mask ?? 1),
    };
  }

  async sendRawTransaction(txHex: string): Promise<{ ok: boolean; reason: string; raw: any }> {
    const r = await this.other<any>('/send_raw_transaction', { tx_as_hex: txHex, do_not_relay: false }, 'broadcast');
    const flags = ['double_spend', 'fee_too_low', 'invalid_input', 'invalid_output', 'low_mixin', 'overspend', 'too_big', 'too_few_outputs', 'tx_extra_too_big', 'nonzero_unlock_time']
      .filter((k) => r[k]);
    const ok = r.status === 'OK' && !flags.length;
    return { ok, reason: ok ? '' : [r.reason, ...flags].filter(Boolean).join(', ') || r.status || 'rejected', raw: r };
  }

  async getTransactions(hashes: string[]): Promise<{ hash: string; inPool: boolean; blockHeight?: number }[]> {
    const r = await this.other<any>('/get_transactions', { txs_hashes: hashes, decode_as_json: false }, 'tx status');
    return (r.txs ?? []).map((t: any) => ({ hash: t.tx_hash, inPool: !!t.in_pool, blockHeight: t.block_height }));
  }
}
