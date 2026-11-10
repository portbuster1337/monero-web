// Network presets. Fallback nodes are only used when monero.fail cannot be
// reached; the live list from monero.fail is always preferred.

export type Network = 'mainnet' | 'stagenet' | 'testnet';

export interface NetworkPreset {
  id: Network;
  label: string;
  networkType: 0 | 1 | 2; // monero-ts MoneroNetworkType
  defaultRpcPort: number;
  localNodeHint: string;
  /** known (height, unix time) points used to estimate a restore height from a date */
  timeline: [number, number][];
  fallbackNodes: string[];
  addressPrefixes: string[];
}

export const NETWORKS: Record<Network, NetworkPreset> = {
  mainnet: {
    id: 'mainnet',
    label: 'Mainnet',
    networkType: 0,
    defaultRpcPort: 18081,
    localNodeHint: 'http://127.0.0.1:18081',
    // genesis, v2 fork (block time 60s -> 120s), recent anchor
    timeline: [[0, 1397818193], [1009827, 1458748658], [3803581, Date.UTC(2026, 10, 10, 21, 40) / 1000]],
    fallbackNodes: [
      'http://csxmritzk2qdgqmou2vwyrwu65xabimvmeniestaartks4fhlocfoeyd.onion:18081',
      'http://doggettmvrazr2i5yrkcszhkdrjyooi6efuaf37zcmg7uqqprrg7ymqd.onion:18089',
      'http://satoshiscgrhxc6pcgogfadkwn5z5mw2oftv7s2vnlj5dypkmqafrpid.onion:18089',
      'http://hq4lqqhblwde7clrfo53oo3fersp52ncwhpoh65tu2ylcwi7aqb7fmqd.onion:18089',
      'http://loveanvthlsepingenr7opdqy6nlhn5jidwvzzxfmwsw2rry5mn2gfqd.onion:18089',
      'http://2cnrtuprdw5ylmnusssmob5ia2tydg6bdtzjce7iyrtl3x4zgi52lrid.onion:18089',
      'http://3gdotfxckfyvyvwogru3vvf4ysgv2v7stplbjinujr2lbh3wxxatayqd.onion:18089',
      'http://doggettpx46kputc5k7dou5su6grtgkycrpsfhvgldrp6cn2rfsdhnad.onion:18089',
    ],
    addressPrefixes: ['4', '8'],
  },
  stagenet: {
    id: 'stagenet',
    label: 'Stagenet (test coins)',
    networkType: 2,
    defaultRpcPort: 38081,
    localNodeHint: 'http://127.0.0.1:38081',
    timeline: [[0, 1520937818], [2248095, Date.UTC(2026, 10, 10, 22, 5) / 1000]],
    fallbackNodes: [
      'http://plowsof3t5hogddwabaeiyrno25efmzfxyro2vligremt7sxpsclfaid.onion:38089',
      'http://ykqlrp7lumcik3ubzz3nfsahkbplfgqshavmgbxb4fauexqzat6idjad.onion:38089',
      'http://plowsofe6cleftfmk2raiw5h2x66atrik3nja4bfd3zrfa2hdlgworad.onion:38089',
      'http://plowsoffjexmxalw73tkjmf422gq6575fc7vicuu4javzn2ynnte6tyd.onion:38089',
    ],
    addressPrefixes: ['5', '7'],
  },
  testnet: {
    id: 'testnet',
    label: 'Testnet',
    networkType: 1,
    defaultRpcPort: 28081,
    localNodeHint: 'http://127.0.0.1:28081',
    timeline: [[0, 1410295020], [2900000, Date.UTC(2026, 10, 10) / 1000]],
    fallbackNodes: [],
    addressPrefixes: ['9', 'A', 'B'],
  },
};

export const BLOCK_TIME_S = 120;

/** Estimate a block height for a date, erring on the early side. */
export function estimateHeightAt(net: Network, date: Date, safetyDays = 3): number {
  const tl = NETWORKS[net].timeline;
  const t = date.getTime() / 1000 - safetyDays * 86400;
  if (t <= tl[0][1]) return 0;
  for (let i = 1; i < tl.length; i++) {
    const [h0, t0] = tl[i - 1];
    const [h1, t1] = tl[i];
    if (t <= t1) return Math.max(0, Math.floor(h0 + ((t - t0) / (t1 - t0)) * (h1 - h0)));
  }
  const [hl, tlast] = tl[tl.length - 1];
  return Math.floor(hl + (t - tlast) / BLOCK_TIME_S);
}

export const MONERO_FAIL = {
  onion: 'http://livk2fpdv4xjnjrbxfz2tw3ptogqacn2dwfzxbxr3srinryxrcewemid.onion',
  clearnet: 'https://monero.fail',
};
