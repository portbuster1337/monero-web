// Color themes. The choice is a plain preference in localStorage (nothing
// secret). public/theme.js applies it before the page renders, so there is
// no flash of the wrong theme; this module handles changes at runtime.

export const THEMES = [
  { id: 'system', label: 'System', hint: 'Follows your device' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
  { id: 'midnight', label: 'Midnight', hint: 'Pure black, for OLED screens' },
  { id: 'sepia', label: 'Sepia', hint: 'Warm and easy on the eyes' },
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];

const KEY = 'xtw-theme';
const LIGHT = '(prefers-color-scheme: light)';

function isTheme(v: unknown): v is ThemeId {
  return THEMES.some((t) => t.id === v);
}

export function getTheme(): ThemeId {
  try {
    const v = localStorage.getItem(KEY);
    return isTheme(v) ? v : 'system';
  } catch {
    return 'system';
  }
}

/** The theme actually shown: "system" becomes light or dark. */
export function resolveTheme(id: ThemeId, prefersLight: boolean): Exclude<ThemeId, 'system'> {
  if (id !== 'system') return id;
  return prefersLight ? 'light' : 'dark';
}

export function applyTheme(id: ThemeId = getTheme()): void {
  const prefersLight = typeof matchMedia === 'function' && matchMedia(LIGHT).matches;
  const root = document.documentElement;
  // switch at once, without the controls' color transitions
  root.classList.add('theme-switching');
  root.dataset.theme = resolveTheme(id, prefersLight);
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
}

export function setTheme(id: ThemeId): void {
  try {
    localStorage.setItem(KEY, id);
  } catch { /* storage disabled: applies to this visit only */ }
  applyTheme(id);
}

/** Keep "System" in step with the device switching between light and dark. */
export function watchSystemTheme(): void {
  if (typeof matchMedia !== 'function') return;
  matchMedia(LIGHT).addEventListener('change', () => {
    if (getTheme() === 'system') applyTheme('system');
  });
}
