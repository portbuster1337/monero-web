// Non-secret preferences (localStorage). Secrets live only in the encrypted vault.

import type { Network } from '../monero/networks.ts';
import type { NodeEntry } from '../monero/nodes.ts';
import { timeoutSignal } from '../net/signals.ts';

export interface CustomNode {
  url: string;
  username?: string;
  password?: string;
  trusted?: boolean;
}

export interface Settings {
  /** Tor relays chosen by the user; empty = use the defaults that ship with this site */
  relays: string[];
  nodeMode: 'auto' | 'custom';
  customNodes: Partial<Record<Network, CustomNode>>;
  allowClearnetNodes: boolean;
  broadcastOverTor: boolean;
  nodeLists: Partial<Record<Network, { at: number; source: string; nodes: NodeEntry[] }>>;
}

const KEY = 'xtw-settings-v2';

/**
 * Public Tor relays that ship with the wallet. A tor-js gateway only forwards
 * encrypted Tor traffic to Tor relays (it can't see what you do), so using a
 * public one needs no trust beyond what a Tor guard gets: your IP address.
 * Sites hosting the wallet can list their own in relays.json.
 */
export const BUILTIN_RELAYS = [
  '142.93.128.183:12298:uEiCH0VdbhryzJcMtCfB0vLA4sOvHdQ4hq5w7CopcwU59bQ', // tor-js public gateway
];

/** Relays published by the site the wallet is served from (./relays.json), if any. */
export async function loadSiteRelays(): Promise<string[]> {
  try {
    const res = await fetch('./relays.json', { cache: 'no-store', credentials: 'same-origin', signal: timeoutSignal(4000) });
    if (!res.ok) return [];
    const j = await res.json();
    const list: unknown = Array.isArray(j) ? j : j?.relays;
    if (!Array.isArray(list)) return [];
    return list.filter((x): x is string => typeof x === 'string').map((x) => x.replace('{host}', location.host).replace('{ws}', location.protocol === 'https:' ? 'wss' : 'ws'));
  } catch {
    return [];
  }
}

export function loadSettings(): Settings {
  const defaults: Settings = {
    relays: [],
    nodeMode: 'auto',
    customNodes: {},
    allowClearnetNodes: true,
    broadcastOverTor: true,
    nodeLists: {},
  };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaults;
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

export function saveSettings(s: Settings): void {
  // a node's RPC password is kept in memory only, never written to disk
  const customNodes = Object.fromEntries(Object.entries(s.customNodes).map(([net, n]) => [net, n && { ...n, password: undefined }]));
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...s, customNodes }));
  } catch { /* storage full or disabled: settings stay in memory */ }
}
