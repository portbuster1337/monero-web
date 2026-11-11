// Node discovery (monero.fail over Tor), health probing and cross-node
// verification. Remote nodes are never trusted: we only use them as data
// sources and cross-check what they tell us against independent nodes.

import { parseNodeUrl, type NodeKind } from '../net/addr.ts';
import type { NetRouter } from '../net/router.ts';
import { DaemonClient, type DaemonInfo } from './daemon.ts';
import { NETWORKS, MONERO_FAIL, type Network } from './networks.ts';

export interface NodeEntry {
  url: string;
  kind: NodeKind;
  source: 'monero.fail' | 'builtin' | 'custom';
  lastHeight?: number;
  country?: string;
  label?: string;
  /** node sends CORS headers, so a browser can call it with plain fetch() */
  cors?: boolean;
}

export interface ProbeResult {
  url: string;
  ok: boolean;
  info?: DaemonInfo;
  error?: string;
}

export interface VerifyResult {
  ok: boolean;
  height: number;          // height at which block hashes were compared
  primaryHash?: string;
  agree: string[];
  disagree: string[];
  unreachable: string[];
  behindBy: number;        // how far the primary is behind the best witness
  reason: string;
  checkedAt: number;
}

const dec = new TextDecoder();

function shuffle<T>(items: T[]): T[] {
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    const j = r[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Turn monero.fail API entries into node entries usable by this wallet. */
export function parseMoneroFailNodes(raw: any[], network: Network): NodeEntry[] {
  const seen = new Set<string>();
  const out: NodeEntry[] = [];
  for (const n of raw) {
    if (!n || n.crypto !== 'monero' || n.nettype !== network || n.available === false || n.is_i2p) continue;
    let addr;
    try {
      addr = parseNodeUrl(String(n.url), NETWORKS[network].defaultRpcPort);
    } catch {
      continue;
    }
    // private addresses on a public list are bogus; i2p is not supported
    if (addr.kind === 'local' || addr.kind === 'lan' || addr.kind === 'i2p') continue;
    if (seen.has(addr.url)) continue;
    seen.add(addr.url);
    out.push({
      url: addr.url,
      kind: addr.kind,
      source: 'monero.fail',
      lastHeight: typeof n.last_height === 'number' ? n.last_height : undefined,
      country: n.country_name || undefined,
      cors: !!n.web_compatible,
    });
  }
  return out;
}

export function builtinNodes(network: Network): NodeEntry[] {
  return NETWORKS[network].fallbackNodes.map((u) => {
    const a = parseNodeUrl(u);
    return { url: a.url, kind: a.kind, source: 'builtin' as const };
  });
}

/** Fetch the healthy node list from monero.fail, over Tor (onion mirror first). */
export async function fetchNodeList(router: NetRouter, network: Network): Promise<{ nodes: NodeEntry[]; source: string }> {
  let lastErr: unknown = new Error('no source');
  for (const base of [MONERO_FAIL.onion, MONERO_FAIL.clearnet]) {
    try {
      const raw: any[] = [];
      for (let page = 1; page <= 5; page++) {
        const url = `${base}/api/v1/nodes/?crypto=monero&network=${network}&type=all&healthy=true&per_page=100&page=${page}`;
        const res = await router.request({
          url,
          method: 'GET',
          purpose: 'node list (monero.fail)',
          timeoutMs: 90_000,
          isolation: router.isolationFor('monero.fail', 0, 'nodelist'),
        });
        if (res.status !== 200) throw new Error(`monero.fail: HTTP ${res.status}`);
        const json = JSON.parse(dec.decode(res.body));
        if (!Array.isArray(json.nodes)) throw new Error('monero.fail: unexpected response');
        raw.push(...json.nodes);
        if (page >= (json.pages ?? 1)) break;
      }
      const nodes = parseMoneroFailNodes(raw, network);
      if (!nodes.length) throw new Error('monero.fail returned no usable nodes');
      return { nodes, source: base };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/**
 * Order candidates: .onion first (no exit relay, end-to-end encrypted), then
 * https, then http clearnet nodes (reached through Tor exits). Nodes far
 * behind the best reported height are dropped; order within a tier is random
 * so load (and any single malicious operator's reach) is spread out.
 */
export function rankNodes(nodes: NodeEntry[], opts: { allowClearnet?: boolean; corsOnly?: boolean } = {}): NodeEntry[] {
  const allowClearnet = opts.allowClearnet ?? true;
  const maxHeight = Math.max(0, ...nodes.map((n) => n.lastHeight ?? 0));
  const fresh = nodes.filter((n) => !n.lastHeight || !maxHeight || n.lastHeight >= maxHeight - 60);
  const tier = (n: NodeEntry) => (n.kind === 'onion' ? 0 : n.url.startsWith('https:') ? 1 : 2);
  const tiers: NodeEntry[][] = [[], [], []];
  for (const n of fresh) {
    if (opts.corsOnly && !n.cors) continue;
    if (n.kind === 'clearnet' && !allowClearnet && !opts.corsOnly) continue;
    if (n.kind !== 'onion' && n.kind !== 'clearnet') continue;
    tiers[tier(n)].push(n);
  }
  return tiers.flatMap((t) => shuffle(t));
}

export async function probeNode(router: NetRouter, url: string, network: Network, opts: { username?: string; password?: string } = {}): Promise<ProbeResult> {
  try {
    const info = await new DaemonClient(router, url, { ...opts, timeoutMs: 75_000 }).getInfo();
    if (info.status !== 'OK') return { url, ok: false, info, error: `node status: ${info.status}` };
    if (info.nettype !== network) return { url, ok: false, info, error: `node is on ${info.nettype}, not ${network}` };
    if (info.busySyncing || (!info.synchronized && info.targetHeight > info.height + 5)) {
      return { url, ok: false, info, error: 'node is still syncing' };
    }
    return { url, ok: true, info };
  } catch (e) {
    return { url, ok: false, error: (e as Error).message };
  }
}

/** Probe candidates (a few at a time) until `want` healthy nodes are found. */
export async function findHealthyNodes(router: NetRouter, candidates: string[], network: Network, want = 3, concurrency = 4, onProgress?: (r: ProbeResult) => void): Promise<ProbeResult[]> {
  const healthy: ProbeResult[] = [];
  const queue = candidates.slice();
  async function worker() {
    while (queue.length && healthy.length < want) {
      const url = queue.shift()!;
      const r = await probeNode(router, url, network);
      onProgress?.(r);
      if (r.ok) healthy.push(r);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));
  // .onion first (no exit relay involved), then by latency
  const tier = (r: ProbeResult) => (r.url.includes('.onion') ? 0 : 1);
  return healthy.sort((a, b) => tier(a) - tier(b) || a.info!.latencyMs - b.info!.latencyMs);
}

/**
 * Check that the primary node is on the same chain as independent witness
 * nodes (each reached over its own Tor circuit). A node that feeds the wallet
 * a fake chain (e.g. to fake an incoming payment) fails this check.
 */
export async function verifyChain(router: NetRouter, primary: ProbeResult, witnesses: ProbeResult[], atHeight?: number): Promise<VerifyResult> {
  const now = Date.now();
  if (!primary.info) {
    return { ok: false, height: 0, agree: [], disagree: [], unreachable: [], behindBy: 0, reason: 'node did not respond', checkedAt: now };
  }
  const live = witnesses.filter((w) => w.ok && w.info && w.url !== primary.url);
  if (!live.length) {
    return { ok: false, height: primary.info.height, agree: [], disagree: [], unreachable: witnesses.map((w) => w.url), behindBy: 0, reason: 'no independent nodes available to cross-check', checkedAt: now };
  }
  const best = Math.max(primary.info.height, ...live.map((w) => w.info!.height));
  const behindBy = best - primary.info.height;
  const lowestTip = Math.min(primary.info.height, ...live.map((w) => w.info!.height));
  // compare a couple of blocks below the lowest tip (or a specific block, if it exists everywhere)
  const height = atHeight !== undefined && atHeight < lowestTip ? Math.max(1, atHeight) : Math.max(1, lowestTip - 2);
  const [primaryHash, ...hashes] = await Promise.all([
    new DaemonClient(router, primary.url).getBlockHash(height).catch(() => undefined),
    ...live.map((w) => new DaemonClient(router, w.url).getBlockHash(height).catch(() => undefined)),
  ]);
  const agree: string[] = [];
  const disagree: string[] = [];
  const unreachable: string[] = [];
  live.forEach((w, i) => {
    if (!hashes[i]) unreachable.push(w.url);
    else if (hashes[i] === primaryHash) agree.push(w.url);
    else disagree.push(w.url);
  });
  let ok = !!primaryHash && agree.length >= 1 && agree.length > disagree.length;
  let reason = ok ? `same chain as ${agree.length} independent node${agree.length > 1 ? 's' : ''}` : '';
  if (!primaryHash) reason = 'node did not return block data';
  else if (!ok && disagree.length) reason = `node disagrees with ${disagree.length} independent node${disagree.length > 1 ? 's' : ''} about the blockchain`;
  else if (!ok) reason = 'could not reach independent nodes to cross-check';
  if (ok && behindBy > 10) {
    ok = false;
    reason = `node is ${behindBy} blocks behind other nodes`;
  }
  return { ok, height, primaryHash, agree, disagree, unreachable, behindBy, reason, checkedAt: now };
}
