import { useState } from 'preact/hooks';
import type { Controller } from '../app/controller.ts';
import type { VaultMeta } from '../storage/vault.ts';
import { ErrorText, Modal, useAction, useStore } from './common.tsx';
import { THEMES, getTheme, setTheme, type ThemeId } from './theme.ts';

/** Theme choice with previews (Settings → Appearance). */
export function ThemePicker() {
  const [theme, set] = useState<ThemeId>(getTheme());
  return (
    <div class="theme-grid" role="radiogroup" aria-label="Theme" data-testid="theme-picker">
      {THEMES.map((t) => (
        <button
          type="button"
          role="radio"
          aria-checked={theme === t.id}
          class={`theme-option ${theme === t.id ? 'active' : ''}`}
          data-theme-id={t.id}
          onClick={() => {
            setTheme(t.id);
            set(t.id);
          }}
        >
          <span class={`swatch swatch-${t.id}`} aria-hidden="true"><i /><i /><i /></span>
          <span class="theme-name">{t.label}</span>
          {'hint' in t && <span class="muted small">{t.hint}</span>}
        </button>
      ))}
    </div>
  );
}

/** Compact theme choice for the screens shown before a wallet is open. */
export function ThemeSelect() {
  const [theme, set] = useState<ThemeId>(getTheme());
  return (
    <label class="theme-inline">
      Theme
      <select value={theme} data-testid="theme-select" onChange={(e) => {
        const id = (e.target as HTMLSelectElement).value as ThemeId;
        setTheme(id);
        set(id);
      }}>
        {THEMES.map((t) => <option value={t.id}>{t.label}</option>)}
      </select>
    </label>
  );
}

/** Switch to another wallet in this tab; each wallet has its own password. */
export function WalletSwitcher(props: { c: Controller; onClose: () => void }) {
  const s = useStore(props.c.store);
  const [target, setTarget] = useState<VaultMeta | null>(null);
  const [pw, setPw] = useState('');
  const open = useAction(async () => {
    if (target) await props.c.switchWallet(target.id, pw);
  });
  return (
    <Modal title="Wallets" onClose={props.onClose}>
      <ul class="wallet-list" data-testid="wallet-list">
        {s.wallets.map((w) => {
          const current = w.id === s.meta?.id;
          const chosen = target?.id === w.id;
          return (
            <li key={w.id}>
              <button
                type="button"
                class={`wallet-item ${chosen ? 'selected' : ''}`}
                disabled={current}
                data-wallet-name={w.name}
                onClick={() => {
                  setTarget(w);
                  setPw('');
                  open.setError(null);
                }}
              >
                <span class="wallet-item-name">{w.name}</span>
                {w.network !== 'mainnet' && <span class="badge">{w.network}</span>}
                {current && <span class="current-tag">● Open</span>}
              </button>
              {chosen && (
                <form class="inline-form" onSubmit={(e) => {
                  e.preventDefault();
                  void open.run();
                }}>
                  <input type="password" autocomplete="current-password" autoFocus placeholder={`Password of “${w.name}”`} data-testid="switch-password" value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
                  <ErrorText error={open.error} />
                  <button type="submit" class="btn btn-primary" disabled={open.busy || !pw}>{open.busy ? 'Opening…' : 'Open this wallet'}</button>
                </form>
              )}
            </li>
          );
        })}
      </ul>
      <p class="muted small">Each wallet has its own password. Opening another wallet saves and closes this one.</p>
      <button type="button" class="btn btn-secondary" onClick={() => props.c.addWallet()}>+ Add a wallet</button>
    </Modal>
  );
}
