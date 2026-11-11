import './polyfills.ts';
import { render } from 'preact';
import { Controller } from '../app/controller.ts';
import { Toasts, useStore } from './common.tsx';
import { CreateWallet, RestoreWallet, Unlock, Welcome } from './onboarding.tsx';
import { applyTheme, watchSystemTheme } from './theme.ts';
import { WalletHome } from './wallet.tsx';
import './styles.css';

applyTheme();
watchSystemTheme();

function App(props: { c: Controller }) {
  const s = useStore(props.c.store);
  let screen;
  switch (s.phase) {
    case 'boot':
      screen = <div class="center-card"><p class="muted">Loading…</p></div>;
      break;
    case 'welcome':
      screen = <Welcome c={props.c} />;
      break;
    case 'create':
      screen = <CreateWallet c={props.c} />;
      break;
    case 'restore':
      screen = <RestoreWallet c={props.c} />;
      break;
    case 'unlock':
      screen = <Unlock c={props.c} />;
      break;
    case 'opening':
      screen = (
        <div class="center-card" data-testid="opening">
          <div class="opening"><span class="spinner" aria-hidden="true" /><span>Opening {s.opening}…</span></div>
        </div>
      );
      break;
    case 'wallet':
      screen = <WalletHome c={props.c} />;
      break;
  }
  return (
    <>
      <main>{screen}</main>
      <Toasts />
    </>
  );
}

// Static hosts (e.g. GitHub Pages) can't send frame-ancestors/X-Frame-Options,
// so refuse to run inside another site's frame (clickjacking).
if (window.top !== window.self) {
  document.body.textContent = 'For your safety this wallet does not run inside a frame. Open it directly.';
  throw new Error('framed');
}

const controller = new Controller();
(globalThis as any).__xtw = controller; // handy for debugging from the console
render(<App c={controller} />, document.getElementById('app')!);
void controller.boot();

// Save when hidden; lock when the page has been hidden for a long time.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    controller.saveSoon();
  } else if (hiddenAt && Date.now() - hiddenAt > 30 * 60_000 && controller.state.phase === 'wallet') void controller.lock();
});
