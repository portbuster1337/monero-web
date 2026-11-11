import { useEffect, useState } from 'preact/hooks';
import { renderSVG } from 'uqr';
import type { Controller, SendReview, Speed } from '../app/controller.ts';
import { formatXmr } from '../monero/units.ts';
import { BLOCK_MINUTES } from '../monero/backlog.ts';
import { shortHost } from '../net/addr.ts';
import type { TxView } from '../wallet/wallet.ts';
import { CopyButton, ErrorText, Field, Modal, shortAddr, timeAgo, toast, useAction, useStore } from './common.tsx';
import { Settings } from './settings.tsx';
import { WalletSwitcher } from './wallets.tsx';

export function ConnectionPill(props: { c: Controller; onClick: () => void }) {
  const s = useStore(props.c.store);
  let cls = 'warn';
  let text = 'Connecting…';
  if (s.tor.state === 'error') {
    cls = 'bad';
    text = 'Tor unavailable';
  } else if (s.conn.status === 'error') {
    cls = 'bad';
    text = 'Offline';
  } else if (s.conn.status === 'connected') {
    const own = s.conn.node && (s.conn.node.kind === 'local' || s.conn.node.kind === 'lan');
    if (s.conn.verify?.ok) {
      cls = 'good';
      text = own ? 'Own node · Verified' : 'Tor · Verified';
    } else {
      cls = 'warn';
      text = own ? 'Own node' : 'Tor · Unverified';
    }
  } else if (s.tor.state === 'starting') {
    text = 'Starting Tor…';
  }
  return (
    <button class={`pill pill-${cls}`} onClick={props.onClick} title={s.conn.message || s.tor.message} data-testid="conn-pill">
      <span class="dot" />
      {text}
    </button>
  );
}

function SyncBar(props: { c: Controller }) {
  const s = useStore(props.c.store);
  const { sync, conn } = s;
  if (conn.status !== 'connected') {
    return <p class="muted small" data-testid="conn-message">{conn.message || s.tor.message}</p>;
  }
  if (sync.state === 'syncing' && sync.target > 0 && sync.percent < 100) {
    return (
      <div class="sync">
        <div class="progress"><div style={{ width: `${Math.max(2, sync.percent).toFixed(1)}%` }} /></div>
        <p class="muted small">Scanning the blockchain… {sync.percent.toFixed(0)}% ({sync.height.toLocaleString()} / {sync.target.toLocaleString()})</p>
      </div>
    );
  }
  if (sync.state === 'error') return <p class="muted small">Sync problem: {sync.error} — retrying</p>;
  if (sync.state === 'synced') return <p class="muted small" data-testid="synced">Synced at block {sync.height.toLocaleString()}</p>;
  return <p class="muted small">Syncing…</p>;
}

/** Monero rule: received money (and change) can be spent after 10 confirmations. */
const UNLOCK_CONFIRMATIONS = 10;

function unlockText(tx: TxView): string {
  if (tx.pending) return `Spendable about ${UNLOCK_CONFIRMATIONS * BLOCK_MINUTES} min after it confirms (${UNLOCK_CONFIRMATIONS} confirmations).`;
  const left = Math.max(1, UNLOCK_CONFIRMATIONS - tx.confirmations);
  return `Spendable in about ${left * BLOCK_MINUTES} min (after ${UNLOCK_CONFIRMATIONS} confirmations).`;
}

/** minutes until all locked money is spendable, if anything is locked */
function minutesUntilUnlocked(txs: TxView[]): number {
  const left = txs.filter((t) => t.locked && !t.failed).map((t) => (t.pending ? UNLOCK_CONFIRMATIONS : Math.max(1, UNLOCK_CONFIRMATIONS - t.confirmations)));
  return left.length ? Math.max(...left) * BLOCK_MINUTES : 0;
}

function TxRow(props: { tx: TxView; unlockHeight?: number }) {
  const { tx } = props;
  const [open, setOpen] = useState(false);
  const status = tx.failed ? 'Failed' : tx.pending ? 'Pending' : tx.confirmations < 10 ? `${tx.confirmations}/10 confirmations` : timeAgo(tx.timestamp);
  return (
    <li class="tx" onClick={() => setOpen(!open)}>
      <div class="tx-main">
        <span class={`tx-icon ${tx.direction}`}>{tx.direction === 'in' ? '↓' : '↑'}</span>
        <div class="tx-text">
          <span class="tx-title">{tx.direction === 'in' ? 'Received' : 'Sent'}</span>
          <span class="muted small">{status}</span>
        </div>
        <span class={`tx-amount ${tx.direction}`}>{tx.direction === 'in' ? '+' : '−'}{formatXmr(tx.amount)} XMR</span>
      </div>
      {open && (
        <div class="tx-details small" onClick={(e) => e.stopPropagation()}>
          <div><span class="muted">Transaction</span> <code class="break">{tx.hash}</code></div>
          {tx.direction === 'out' && <div><span class="muted">Fee</span> {formatXmr(tx.fee)} XMR</div>}
          {tx.height !== undefined && <div><span class="muted">Block</span> {tx.height.toLocaleString()}</div>}
          {tx.destinations.map((d) => <div><span class="muted">To</span> <code>{shortAddr(d.address, 10)}</code> {formatXmr(d.amount)} XMR</div>)}
          {tx.locked && <div class="muted">{unlockText(tx)}</div>}
        </div>
      )}
    </li>
  );
}

function Receive(props: { c: Controller; onClose: () => void }) {
  const s = useStore(props.c.store);
  const load = useAction(async (forceNew: boolean) => {
    await props.c.receiveAddress(forceNew);
  });
  useEffect(() => {
    void load.run(false);
  }, []);
  const addr = s.receive?.address;
  return (
    <Modal title="Receive" onClose={props.onClose}>
      {addr ? (
        <div class="receive">
          <div class="qr" dangerouslySetInnerHTML={{ __html: renderSVG(`monero:${addr}`, { border: 2, whiteColor: '#ffffff', blackColor: '#111111' }) }} />
          <code class="address" data-testid="receive-address">{addr}</code>
          <div class="row row-center">
            <CopyButton text={addr} label="Copy address" />
            <button class="btn btn-secondary" disabled={load.busy} onClick={() => load.run(true)}>New address</button>
          </div>
          <p class="muted small center">Use a fresh address for each payment — they all belong to this wallet, but can't be linked together by others.</p>
        </div>
      ) : (
        <p class="muted">{load.busy ? 'Preparing an address…' : ''}</p>
      )}
      <ErrorText error={load.error} />
    </Modal>
  );
}

const SPEEDS: [Speed, string][] = [['standard', 'Standard'], ['fast', 'Fast']];

function Send(props: { c: Controller; onClose: () => void }) {
  const s = useStore(props.c.store);
  const [address, setAddress] = useState('');
  const [amount, setAmount] = useState('');
  const [max, setMax] = useState(false);
  const [speed, setSpeed] = useState<Speed>('standard');
  const [review, setReview] = useState<SendReview | null>(null);
  const [done, setDone] = useState<{ hashes: string[]; seenBy: number } | null>(null);
  const prepare = useAction(async () => {
    setReview(await props.c.prepareSend(address, max ? 'all' : amount, speed));
  });
  const send = useAction(async () => {
    if (!review) return;
    const r = await props.c.confirmSend(review);
    setDone(r);
    toast('Transaction sent', 'ok');
  });

  if (done) {
    return (
      <Modal title="Sent" onClose={props.onClose}>
        <div class="done">
          <div class="big-check">✓</div>
          <p>Your transaction was broadcast over Tor.</p>
          <p class="muted small">{done.seenBy > 0 ? `Already seen by ${done.seenBy} other node${done.seenBy > 1 ? 's' : ''}.` : 'Waiting for other nodes to see it.'}</p>
          {done.hashes.map((h) => <code class="break small" data-testid="sent-hash">{h}</code>)}
          <button class="btn btn-primary" onClick={props.onClose}>Done</button>
        </div>
      </Modal>
    );
  }

  if (review) {
    const fc = review.feeCheck;
    return (
      <Modal title="Review" onClose={props.onClose}>
        <dl class="review">
          <dt>To</dt><dd><code class="break">{review.address}</code></dd>
          <dt>Amount</dt><dd data-testid="review-amount">{formatXmr(review.amount)} XMR</dd>
          <dt>Network fee</dt><dd data-testid="review-fee">{formatXmr(review.fee)} XMR</dd>
          <dt>Total</dt><dd><strong>{formatXmr(review.amount + review.fee)} XMR</strong></dd>
          {review.eta && <><dt>Confirms in</dt><dd data-testid="review-eta">{review.eta}</dd></>}
        </dl>
        {review.fastNotNeeded && <p class="note">The network is quiet right now: Standard would most likely make the same block for a lower fee.</p>}
        <p class={`check-line ${fc.level}`} data-testid="fee-check">{fc.level === 'ok' ? '✓' : fc.level === 'warn' ? '⚠' : '✕'} {fc.message}</p>
        <p class="muted small">Broadcast over a fresh Tor circuit via {review.broadcastVia}{review.txs.length > 1 ? ` (${review.txs.length} transactions)` : ''}.</p>
        <ErrorText error={send.error} />
        <div class="row">
          <button class="btn btn-secondary" disabled={send.busy} onClick={() => setReview(null)}>Back</button>
          <button class="btn btn-primary" data-testid="confirm-send" disabled={send.busy || fc.level === 'block'} onClick={() => send.run()}>{send.busy ? 'Sending…' : 'Send'}</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Send" onClose={props.onClose}>
      <form onSubmit={(e) => {
        e.preventDefault();
        void prepare.run();
      }}>
        <Field label="Recipient address">
          <textarea rows={3} spellcheck={false} autocomplete="off" class="mono" data-testid="send-address" value={address} onInput={(e) => setAddress((e.target as HTMLTextAreaElement).value.trim())} />
        </Field>
        <Field label="Amount (XMR)" hint={`Available: ${formatXmr(s.unlocked)} XMR`}>
          <div class="input-group">
            <input inputMode="decimal" data-testid="send-amount" disabled={max} value={max ? 'All available' : amount} placeholder="0.00" onInput={(e) => setAmount((e.target as HTMLInputElement).value)} />
            <button type="button" class={`btn btn-secondary ${max ? 'active' : ''}`} onClick={() => setMax(!max)}>Max</button>
          </div>
        </Field>
        <Field label="Speed" hint={speed === 'standard'
          ? 'The lowest fee that confirms promptly: usually the next block, about 2 minutes.'
          : 'Pays what it takes to get into the next block even when the network is busy.'}>
          <div class="segmented">
            {SPEEDS.map(([id, label]) => (
              <button type="button" class={speed === id ? 'active' : ''} data-testid={`speed-${id}`} onClick={() => setSpeed(id)}>{label}</button>
            ))}
          </div>
        </Field>
        <ErrorText error={prepare.error} />
        <button type="submit" class="btn btn-primary btn-lg" data-testid="review-send" disabled={prepare.busy || !address || (!max && !amount)}>{prepare.busy ? 'Preparing…' : 'Review'}</button>
      </form>
    </Modal>
  );
}

export function WalletHome(props: { c: Controller }) {
  const s = useStore(props.c.store);
  const [panel, setPanel] = useState<'send' | 'receive' | 'settings' | 'wallets' | null>(null);
  // sending needs an up-to-date view of our outputs: wait for one full sync
  const canSend = s.conn.status === 'connected' && !!s.sync.lastAt;
  return (
    <div class="wallet">
      <header class="topbar">
        <div class="title">
          <button class="wallet-switch" title="Switch wallet" data-testid="wallet-switch" onClick={() => setPanel('wallets')}>
            <span class="wallet-title">{s.meta?.name}</span>
            <span class="chevron" aria-hidden="true">▾</span>
          </button>
          {s.meta && s.meta.network !== 'mainnet' && <span class="badge">{s.meta.network}</span>}
        </div>
        <div class="top-actions">
          <ConnectionPill c={props.c} onClick={() => setPanel('settings')} />
          <button class="icon-btn" aria-label="Settings" title="Settings" onClick={() => setPanel('settings')}>⚙</button>
          <button class="icon-btn" aria-label="Lock" title="Lock wallet" onClick={() => void props.c.lock()}>🔒</button>
        </div>
      </header>

      <section class="balance-card">
        <span class="muted">Balance</span>
        <div class="balance" data-testid="balance">{formatXmr(s.balance)} <span class="unit">XMR</span></div>
        {s.unlocked !== s.balance && (
          <div class="muted small" data-testid="unlocked">
            {formatXmr(s.unlocked)} XMR spendable now{minutesUntilUnlocked(s.txs) > 0 ? ` · the rest in about ${minutesUntilUnlocked(s.txs)} min` : ''}
          </div>
        )}
        <SyncBar c={props.c} />
        <div class="actions">
          <button class="btn btn-secondary btn-lg" onClick={() => setPanel('receive')}>↓ Receive</button>
          <button class="btn btn-primary btn-lg" disabled={!canSend} title={canSend ? '' : 'Available once the wallet is synced'} data-testid="open-send" onClick={() => setPanel('send')}>↑ Send</button>
        </div>
      </section>

      <section class="activity">
        <h3>Activity</h3>
        {s.txs.length ? (
          <ul class="tx-list" data-testid="tx-list">
            {s.txs.map((tx) => <TxRow key={tx.hash + tx.direction} tx={tx} />)}
          </ul>
        ) : (
          <p class="muted empty">No transactions yet.</p>
        )}
      </section>

      {s.conn.node && (
        <footer class="footnote muted small">
          {s.conn.node.kind === 'onion' ? 'Onion node' : s.conn.node.kind === 'clearnet' ? 'Clearnet node via Tor exit' : 'Your node (direct)'} {shortHost(s.conn.node.url)}
        </footer>
      )}

      {panel === 'send' && <Send c={props.c} onClose={() => setPanel(null)} />}
      {panel === 'receive' && <Receive c={props.c} onClose={() => setPanel(null)} />}
      {panel === 'settings' && <Settings c={props.c} onClose={() => setPanel(null)} />}
      {panel === 'wallets' && <WalletSwitcher c={props.c} onClose={() => setPanel(null)} />}
    </div>
  );
}
