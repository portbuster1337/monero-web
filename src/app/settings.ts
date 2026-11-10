// Non-secret preferences (localStorage). Secrets live only in the encrypted vault.

import type { Network } from '../monero/networks.ts';
import type { NodeEntry } from '../monero/nodes.ts';
import type { TorMode } from '../net/router.ts';

export interface CustomNode {
  url: string;
  username?: string;
  password?: string;
  trusted?: boolean;
}

export interface Settings {
  torMode: TorMode;
  relay: string;
  nodeMode: 'auto' | 'custom';
  customNodes: Partial<Record<Network, CustomNode>>;
  allowClearnetNodes: boolean;
  broadcastOverTor: boolean;
  nodeLists: Partial<Record<Network, { at: number; source: string; nodes: NodeEntry[] }>>;
}

const KEY = 'xtw-settings-v1';

export function defaultRelay(): string {
  if (typeof location === 'undefined') return '';
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/tor`;
}

export function loadSettings(): Settings {
  const defaults: Settings = {
    torMode: 'builtin',
    relay: '',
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
  localStorage.setItem(KEY, JSON.stringify(s));
}
