import { useState } from 'preact/hooks';
import type { Controller } from '../app/controller.ts';
import type { Network } from '../monero/networks.ts';
import { Field, ErrorText, useAction, useStore } from './common.tsx';
import { ThemeSelect } from './wallets.tsx';

function NetworkPicker(props: { value: Network; onChange: (n: Network) => void }) {
  return (
    <div class="segmented" role="radiogroup" aria-label="Network">
      {(['mainnet', 'stagenet'] as Network[]).map((n) => (
        <button
          type="button"
          role="radio"
          aria-checked={props.value === n}
          class={props.value === n ? 'active' : ''}
          onClick={() => props.onChange(n)}
        >
          {n === 'mainnet' ? 'Mainnet' : 'Stagenet (test)'}
        </button>
      ))}
    </div>
  );
}

function passwordProblem(p: string, p2: string): string | null {
  if (p.length < 8) return 'Use a password with at least 8 characters';
  if (p !== p2) return 'Passwords do not match';
  return null;
}

export function Welcome(props: { c: Controller }) {
  const s = useStore(props.c.store);
  return (
    <div class="center-card">
      <div class="brand">
        <img src="./favicon.svg" alt="" width="56" height="56" />
        <h1>Monero Tor Wallet</h1>
      </div>
      <p class="lead">A Monero wallet that runs in your browser and reaches the network only through Tor. Your keys never leave this device.</p>
      {s.bootError && <p class="error-text">{s.bootError}</p>}
      <div class="stack">
        <button class="btn btn-primary btn-lg" disabled={!!s.bootError} onClick={() => props.c.go('create')}>Create a new wallet</button>
        <button class="btn btn-secondary btn-lg" disabled={!!s.bootError} onClick={() => props.c.go('restore')}>Restore from seed</button>
        {s.wallets.length > 0 && <button class="btn btn-link" onClick={() => props.c.go('unlock')}>Back to unlock</button>}
      </div>
      <ThemeSelect />
    </div>
  );
}

export function CreateWallet(props: { c: Controller }) {
  const [name, setName] = useState('My wallet');
  const [network, setNetwork] = useState<Network>('mainnet');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [seed, setSeed] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const create = useAction(async () => {
    const problem = passwordProblem(pw, pw2);
    if (problem) throw new Error(problem);
    setSeed(await props.c.createWallet(name, network, pw));
  });
  const finish = useAction(() => props.c.finishCreate());

  if (seed) {
    const words = seed.split(' ');
    return (
      <div class="center-card wide">
        <h1>Your recovery seed</h1>
        <p class="lead">Write these 25 words down, in order, and keep them offline. Anyone with them can spend your funds; without them a lost browser profile means lost funds.</p>
        <ol class="seed-grid" data-testid="seed">
          {words.map((w) => <li>{w}</li>)}
        </ol>
        <label class="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved((e.target as HTMLInputElement).checked)} />
          I have written down my seed
        </label>
        <ErrorText error={finish.error} />
        <div class="row">
          <button class="btn btn-secondary" onClick={async () => {
            await props.c.cancelCreate();
            setSeed(null);
          }}>Cancel</button>
          <button class="btn btn-primary" disabled={!saved || finish.busy} onClick={() => finish.run()}>{finish.busy ? 'Opening…' : 'Open wallet'}</button>
        </div>
      </div>
    );
  }

  return (
    <form class="center-card" onSubmit={(e) => {
      e.preventDefault();
      void create.run();
    }}>
      <h1>New wallet</h1>
      <Field label="Name">
        <input value={name} maxLength={40} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      </Field>
      <Field label="Network">
        <NetworkPicker value={network} onChange={setNetwork} />
      </Field>
      <Field label="Password" hint="Encrypts the wallet in this browser.">
        <input type="password" autocomplete="new-password" value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
      </Field>
      <Field label="Repeat password">
        <input type="password" autocomplete="new-password" value={pw2} onInput={(e) => setPw2((e.target as HTMLInputElement).value)} />
      </Field>
      <ErrorText error={create.error} />
      <div class="row">
        <button type="button" class="btn btn-secondary" onClick={() => props.c.go(props.c.state.wallets.length ? 'unlock' : 'welcome')}>Back</button>
        <button type="submit" class="btn btn-primary" disabled={create.busy}>{create.busy ? 'Creating…' : 'Create wallet'}</button>
      </div>
    </form>
  );
}

export function RestoreWallet(props: { c: Controller }) {
  const [name, setName] = useState('Restored wallet');
  const [network, setNetwork] = useState<Network>('mainnet');
  const [seed, setSeed] = useState('');
  const [date, setDate] = useState('');
  const [height, setHeight] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const restore = useAction(async () => {
    const problem = passwordProblem(pw, pw2);
    if (problem) throw new Error(problem);
    await props.c.restoreWallet({ name, network, password: pw, seed, date: date || undefined, height: height ? Number(height) : undefined });
  });
  return (
    <form class="center-card" onSubmit={(e) => {
      e.preventDefault();
      void restore.run();
    }}>
      <h1>Restore wallet</h1>
      <Field label="Name">
        <input value={name} maxLength={40} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      </Field>
      <Field label="Network">
        <NetworkPicker value={network} onChange={setNetwork} />
      </Field>
      <Field label="25-word seed">
        <textarea rows={4} spellcheck={false} autocomplete="off" autocapitalize="off" value={seed} onInput={(e) => setSeed((e.target as HTMLTextAreaElement).value)} />
      </Field>
      <Field label="Wallet created around (optional)" hint="Scanning starts two weeks before this date. Leave empty to scan the whole chain (slow).">
        <input type="date" value={date} onInput={(e) => setDate((e.target as HTMLInputElement).value)} />
      </Field>
      <details class="advanced">
        <summary>Advanced</summary>
        <Field label="Restore height" hint="Exact block height to start scanning from (overrides the date).">
          <input inputMode="numeric" value={height} onInput={(e) => setHeight((e.target as HTMLInputElement).value.replace(/\D/g, ''))} />
        </Field>
      </details>
      <Field label="New password" hint="Encrypts the wallet in this browser.">
        <input type="password" autocomplete="new-password" value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
      </Field>
      <Field label="Repeat password">
        <input type="password" autocomplete="new-password" value={pw2} onInput={(e) => setPw2((e.target as HTMLInputElement).value)} />
      </Field>
      <ErrorText error={restore.error} />
      <div class="row">
        <button type="button" class="btn btn-secondary" onClick={() => props.c.go(props.c.state.wallets.length ? 'unlock' : 'welcome')}>Back</button>
        <button type="submit" class="btn btn-primary" disabled={restore.busy}>{restore.busy ? 'Restoring…' : 'Restore wallet'}</button>
      </div>
    </form>
  );
}

export function Unlock(props: { c: Controller }) {
  const s = useStore(props.c.store);
  const [id, setId] = useState(s.wallets[s.wallets.length - 1]?.id ?? '');
  const [pw, setPw] = useState('');
  const unlock = useAction(async () => {
    await props.c.unlock(id, pw);
  });
  const meta = s.wallets.find((w) => w.id === id);
  return (
    <form class="center-card" onSubmit={(e) => {
      e.preventDefault();
      void unlock.run();
    }}>
      <div class="brand">
        <img src="./favicon.svg" alt="" width="48" height="48" />
        <h1>Unlock wallet</h1>
      </div>
      {s.wallets.length > 1 ? (
        <Field label="Wallet">
          <select value={id} onChange={(e) => setId((e.target as HTMLSelectElement).value)}>
            {s.wallets.map((w) => <option value={w.id}>{w.name}{w.network !== 'mainnet' ? ` (${w.network})` : ''}</option>)}
          </select>
        </Field>
      ) : meta && (
        <p class="wallet-name">{meta.name} {meta.network !== 'mainnet' && <span class="badge">{meta.network}</span>}</p>
      )}
      <Field label="Password">
        <input type="password" autocomplete="current-password" autoFocus value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
      </Field>
      <ErrorText error={unlock.error ?? s.openError} />
      <button type="submit" class="btn btn-primary btn-lg" disabled={unlock.busy || !pw}>{unlock.busy ? 'Unlocking…' : 'Unlock'}</button>
      <div class="row row-center">
        <button type="button" class="btn btn-link" onClick={() => props.c.go('welcome')}>Add another wallet</button>
      </div>
      <ThemeSelect />
    </form>
  );
}
