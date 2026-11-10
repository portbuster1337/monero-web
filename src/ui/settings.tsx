import { useState } from 'preact/hooks';
import type { Controller } from '../app/controller.ts';
import type { CustomNode } from '../app/settings.ts';
import { defaultRelay } from '../app/settings.ts';
import { parseNodeUrl, shortHost } from '../net/addr.ts';
import { parseTorEntry } from '../net/router.ts';
import { NETWORKS } from '../monero/networks.ts';
import { ErrorText, Field, Modal, toast, useAction, useStore } from './common.tsx';

function Status(props: { c: Controller }) {
  const s = useStore(props.c.store);
  const { conn, tor } = s;
  const node = conn.node;
  const torTime = tor.readyAt && tor.startedAt ? ` in ${((tor.readyAt - tor.startedAt) / 1000).toFixed(1)}s` : '';
  return (
    <dl class="status" data-testid="status">
      <dt>Tor</dt>
      <dd>{props.c.settings.torMode === 'system' ? 'System Tor daemon (via companion)' : `${tor.message}${tor.state === 'ready' ? torTime : ''}`}{tor.error ? ` — ${tor.error}` : ''}</dd>
      <dt>Node</dt>
      <dd>
        {node ? (
          <>
            <code>{shortHost(node.url)}</code>{' '}
            <span class="badge">{node.kind === 'onion' ? '.onion' : node.kind === 'clearnet' ? 'clearnet via Tor' : node.kind === 'local' ? 'this computer' : 'LAN'}</span>
            <span class="muted"> · height {node.height.toLocaleString()}</span>
          </>
        ) : conn.message || '—'}
      </dd>
      <dt>Verification</dt>
      <dd data-testid="verify">
        {conn.verify ? (
          <span class={conn.verify.ok ? 'good' : 'warn'}>{conn.verify.ok ? '✓ ' : '⚠ '}{conn.verify.reason}{conn.verify.ok ? ` (block ${conn.verify.height.toLocaleString()})` : ''}</span>
        ) : '—'}
      </dd>
      {conn.listSource && (
        <>
          <dt>Node list</dt>
          <dd>{conn.listSource}</dd>
        </>
      )}
    </dl>
  );
}

function Activity(props: { c: Controller }) {
  useStore(props.c.store);
  const items = props.c.activity.slice(-40).reverse();
  return (
    <ul class="activity-log small" data-testid="activity-log">
      {items.map((a) => (
        <li>
          <span class="muted">{new Date(a.at).toLocaleTimeString()}</span>
          <span class={`route route-${a.via}`}>{a.via === 'tor' ? 'Tor' : a.via === 'system-tor' ? 'System Tor' : a.via === 'local' ? 'Direct (own node)' : 'Blocked'}</span>
          <code>{a.kind === 'onion' ? `${a.host.slice(0, 10)}….onion` : a.host}</code>
          <span class="muted">{a.purpose ?? a.path}</span>
          <span class={a.error ? 'bad' : 'muted'}>{a.error ? 'error' : `${a.status ?? ''} ${a.ms !== undefined ? `${a.ms}ms` : ''}`}</span>
        </li>
      ))}
      {!items.length && <li class="muted">No requests yet.</li>}
    </ul>
  );
}

function Connection(props: { c: Controller }) {
  const s = useStore(props.c.store);
  const st = props.c.settings;
  const network = s.meta?.network ?? 'mainnet';
  const existing = st.customNodes[network];
  const [torMode, setTorMode] = useState(st.torMode);
  const [relay, setRelay] = useState(st.relay || defaultRelay());
  const [nodeMode, setNodeMode] = useState(st.nodeMode);
  const [url, setUrl] = useState(existing?.url ?? '');
  const [user, setUser] = useState(existing?.username ?? '');
  const [pass, setPass] = useState(existing?.password ?? '');
  const [trusted, setTrusted] = useState(!!existing?.trusted);
  const [allowClearnet, setAllowClearnet] = useState(st.allowClearnetNodes);
  const [overTor, setOverTor] = useState(st.broadcastOverTor);
  let kind: string | null = null;
  try {
    kind = url ? parseNodeUrl(url, NETWORKS[network].defaultRpcPort).kind : null;
  } catch {
    kind = null;
  }
  const own = kind === 'local' || kind === 'lan';
  const save = useAction(async () => {
    if (torMode === 'builtin') parseTorEntry(relay);
    let customNodes = st.customNodes;
    if (nodeMode === 'custom') {
      const a = parseNodeUrl(url, NETWORKS[network].defaultRpcPort);
      if (a.kind === 'i2p') throw new Error('I2P nodes are not supported');
      const node: CustomNode = { url: a.url, username: user || undefined, password: pass || undefined, trusted: own && trusted };
      customNodes = { ...customNodes, [network]: node };
    }
    await props.c.applyConnectionSettings({ torMode, relay, nodeMode, customNodes, allowClearnetNodes: allowClearnet, broadcastOverTor: overTor });
    toast('Connection settings saved', 'ok');
  });
  return (
    <form onSubmit={(e) => {
      e.preventDefault();
      void save.run();
    }}>
      <h3>Tor</h3>
      <div class="choice">
        <label class="radio">
          <input type="radio" name="tor" checked={torMode === 'builtin'} onChange={() => setTorMode('builtin')} />
          <span><strong>Built-in Tor</strong> — Tor runs inside this page. The relay below only forwards encrypted Tor traffic; it can't see what you do.</span>
        </label>
        {torMode === 'builtin' && (
          <Field label="Tor relay" hint="A WebSocket bridge (ws:// or wss://, e.g. the one built into the companion server) or a tor-js gateway (ip:port:certhash).">
            <input class="mono" value={relay} data-testid="relay" onInput={(e) => setRelay((e.target as HTMLInputElement).value.trim())} />
          </Field>
        )}
        <label class={`radio ${s.companion?.systemTor ? '' : 'disabled'}`}>
          <input type="radio" name="tor" disabled={!s.companion?.systemTor} checked={torMode === 'system'} onChange={() => setTorMode('system')} />
          <span><strong>System Tor</strong> — use the Tor daemon on this computer (through the companion server).{!s.companion?.systemTor && ' Not detected.'}</span>
        </label>
      </div>

      <h3>Node</h3>
      <div class="choice">
        <label class="radio">
          <input type="radio" name="node" checked={nodeMode === 'auto'} onChange={() => setNodeMode('auto')} />
          <span><strong>Automatic</strong> — healthy nodes from monero.fail, .onion first. Each is cross-checked against independent nodes.</span>
        </label>
        <label class="radio">
          <input type="radio" name="node" checked={nodeMode === 'custom'} onChange={() => setNodeMode('custom')} />
          <span><strong>Choose a node</strong> — a .onion node, or your own node on this computer or your network.</span>
        </label>
        {nodeMode === 'custom' && (
          <div class="indent">
            <Field label="Node address" hint={`e.g. abc…xyz.onion:18089, ${NETWORKS[network].localNodeHint} or http://192.168.1.10:${NETWORKS[network].defaultRpcPort}`}>
              <input class="mono" value={url} data-testid="custom-node" onInput={(e) => setUrl((e.target as HTMLInputElement).value.trim())} />
            </Field>
            {own && (
              <div class="note">
                {kind === 'lan' ? 'A node on your local network' : 'A node on this computer'} is reached directly — Tor cannot reach private networks.
                {kind === 'lan' && ' Traffic to it is not encrypted on your network unless it uses https.'}
                {!s.companion?.localNodes && ' Without the companion server the node must allow this page in --rpc-access-control-origins.'}
                {' '}Run it with <code>--tx-proxy tor,127.0.0.1:9050,disable_noise</code> so it also relays over Tor.
                <label class="check">
                  <input type="checkbox" checked={trusted} onChange={(e) => setTrusted((e.target as HTMLInputElement).checked)} />
                  This is my node — trust it
                </label>
              </div>
            )}
            {kind === 'clearnet' && <div class="note">Clearnet nodes are reached through a Tor exit relay. A .onion node is more private.</div>}
            <details class="advanced">
              <summary>Login (if the node uses --rpc-login)</summary>
              <div class="row">
                <input placeholder="username" value={user} onInput={(e) => setUser((e.target as HTMLInputElement).value)} />
                <input placeholder="password" type="password" value={pass} onInput={(e) => setPass((e.target as HTMLInputElement).value)} />
              </div>
            </details>
          </div>
        )}
      </div>

      <details class="advanced">
        <summary>Advanced</summary>
        <label class="check">
          <input type="checkbox" checked={allowClearnet} onChange={(e) => setAllowClearnet((e.target as HTMLInputElement).checked)} />
          Also use clearnet nodes (through Tor exits) when picking automatically
        </label>
        <label class="check">
          <input type="checkbox" checked={overTor} onChange={(e) => setOverTor((e.target as HTMLInputElement).checked)} />
          Broadcast my transactions over Tor even when using my own node
        </label>
      </details>

      <ErrorText error={save.error} />
      <button type="submit" class="btn btn-primary" disabled={save.busy}>{save.busy ? 'Reconnecting…' : 'Save & reconnect'}</button>
    </form>
  );
}

function WalletSection(props: { c: Controller }) {
  const s = useStore(props.c.store);
  const [mode, setMode] = useState<'none' | 'seed' | 'password' | 'delete'>('none');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [seed, setSeed] = useState<string | null>(null);
  const act = useAction(async () => {
    if (mode === 'seed') setSeed(await props.c.revealSeed(pw));
    if (mode === 'password') {
      if (pw2.length < 8) throw new Error('Use a new password with at least 8 characters');
      await props.c.changePassword(pw, pw2);
      toast('Password changed', 'ok');
      setMode('none');
    }
    if (mode === 'delete') {
      await props.c.revealSeed(pw); // password check
      await props.c.deleteWallet(s.meta!.id);
    }
    setPw('');
    setPw2('');
  });
  return (
    <div>
      <div class="row wrap">
        <button class="btn btn-secondary" onClick={() => { setMode('seed'); setSeed(null); }}>Show seed</button>
        <button class="btn btn-secondary" onClick={() => setMode('password')}>Change password</button>
        <button class="btn btn-danger" onClick={() => setMode('delete')}>Remove wallet</button>
      </div>
      {mode !== 'none' && !seed && (
        <form class="inline-form" onSubmit={(e) => {
          e.preventDefault();
          void act.run();
        }}>
          {mode === 'delete' && <p class="warn">This removes the wallet from this browser. Make sure you have the seed — it's the only way to restore the funds.</p>}
          <input type="password" placeholder={mode === 'password' ? 'Current password' : 'Password'} value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
          {mode === 'password' && <input type="password" placeholder="New password" value={pw2} onInput={(e) => setPw2((e.target as HTMLInputElement).value)} />}
          <button class={`btn ${mode === 'delete' ? 'btn-danger' : 'btn-primary'}`} disabled={act.busy || !pw}>{mode === 'seed' ? 'Show' : mode === 'password' ? 'Change' : 'Remove'}</button>
        </form>
      )}
      {seed && (
        <div>
          <ol class="seed-grid small">{seed.split(' ').map((w) => <li>{w}</li>)}</ol>
          <button class="btn btn-secondary" onClick={() => { setSeed(null); setMode('none'); }}>Hide</button>
        </div>
      )}
      <ErrorText error={act.error} />
    </div>
  );
}

export function Settings(props: { c: Controller; onClose: () => void }) {
  const [tab, setTab] = useState<'connection' | 'activity' | 'wallet'>('connection');
  return (
    <Modal title="Settings" onClose={props.onClose} wide>
      <Status c={props.c} />
      <div class="tabs" role="tablist">
        <button role="tab" class={tab === 'connection' ? 'active' : ''} onClick={() => setTab('connection')}>Connection</button>
        <button role="tab" class={tab === 'activity' ? 'active' : ''} onClick={() => setTab('activity')}>Network activity</button>
        <button role="tab" class={tab === 'wallet' ? 'active' : ''} onClick={() => setTab('wallet')}>Wallet</button>
      </div>
      {tab === 'connection' && <Connection c={props.c} />}
      {tab === 'activity' && (
        <div>
          <p class="muted small">Every request this wallet makes, and the route it took. Nothing goes to a public address without Tor.</p>
          <Activity c={props.c} />
        </div>
      )}
      {tab === 'wallet' && <WalletSection c={props.c} />}
    </Modal>
  );
}
