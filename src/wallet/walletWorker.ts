// Main-thread client for the wallet worker. It speaks monero-ts's worker
// message protocol ([objectId, fnName, callbackId, ...args]) and serves the
// worker's HTTP requests through the network router (Tor-only policy).

import type { NetRouter } from '../net/router.ts';

type Callback = (...args: any[]) => void;

interface NetMessage {
  id: number;
  cancel?: number;
  method: 'GET' | 'POST';
  uri: string;
  body: Uint8Array | string;
  binary: boolean;
  username: string;
  password: string;
}

export class WorkerError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
  }
}

function uuid(): string {
  return crypto.randomUUID();
}

export class WalletWorker {
  readonly worker: Worker;
  #callbacks = new Map<string, Callback | [Callback, boolean]>();
  #inflight = new Map<number, AbortController>();
  #router: NetRouter;

  constructor(router: NetRouter, workerUrl = './wallet.worker.js') {
    this.#router = router;
    this.worker = new Worker(workerUrl, { name: 'wallet' });
    const ch = new MessageChannel();
    this.worker.postMessage({ __xtwNetPort: ch.port2 }, [ch.port2]);
    ch.port1.onmessage = (ev) => this.#onNet(ch.port1, ev.data as NetMessage);
    this.worker.onmessage = (e) => this.#onMessage(e.data);
    this.worker.onerror = (e) => console.error('wallet worker error', e.message);
  }

  #onMessage(data: any[]) {
    const key = `${data[0]}:${data[1]}`;
    const cb = this.#callbacks.get(key);
    if (!cb) return;
    if (Array.isArray(cb)) {
      cb[0](...data.slice(2)); // persistent listener callback
    } else {
      this.#callbacks.delete(key);
      cb(data[2]);
    }
  }

  async #onNet(port: MessagePort, m: NetMessage) {
    if (m.cancel) {
      this.#inflight.get(m.cancel)?.abort();
      return;
    }
    const ac = new AbortController();
    this.#inflight.set(m.id, ac);
    try {
      const path = new URL(m.uri).pathname;
      const res = await this.#router.request({
        url: m.uri,
        method: m.method,
        body: m.body,
        username: m.username || undefined,
        password: m.password || undefined,
        timeoutMs: path.endsWith('.bin') ? 300_000 : 120_000,
        signal: ac.signal,
        purpose: `wallet ${path}`,
      });
      const body = res.body.slice().buffer;
      port.postMessage({ id: m.id, ok: true, status: res.status, statusText: res.statusText, headers: res.headers, body }, [body]);
    } catch (e) {
      port.postMessage({ id: m.id, ok: false, error: (e as Error).message });
    } finally {
      this.#inflight.delete(m.id);
    }
  }

  invoke<T = any>(objectId: string | undefined, fn: string, args: unknown[] = []): Promise<T> {
    const oid = objectId ?? uuid();
    const callbackId = uuid();
    return new Promise<T>((resolve, reject) => {
      this.#callbacks.set(`${oid}:${callbackId}`, (resp: any) => {
        if (resp && resp.error) {
          const err = new WorkerError(resp.error.message ?? String(resp.error), resp.error.code);
          reject(err);
        } else resolve(resp ? resp.result : undefined);
      });
      this.worker.postMessage([oid, fn, callbackId, ...args]);
    });
  }

  /** Register a persistent callback for worker events like "onSyncProgress_<id>". */
  on(objectId: string, event: string, fn: Callback): () => void {
    const key = `${objectId}:${event}`;
    this.#callbacks.set(key, [fn, true]);
    return () => this.#callbacks.delete(key);
  }

  terminate(): void {
    for (const ac of this.#inflight.values()) ac.abort();
    this.worker.terminate();
  }
}
