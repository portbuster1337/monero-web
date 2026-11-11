import { defineConfig, type Plugin } from 'vite';
import process from 'node:process';

// The wallet is a static site: every action (Tor, scanning, signing,
// verification) runs in the browser. Any static host works — GitHub Pages,
// IPFS, nginx, `npx vite preview`. All URLs are relative (base './'), so it
// also works from a sub-path like https://user.github.io/repo/.

// Static hosts like GitHub Pages can't send security headers, so the policy
// ships inside the page. connect-src can't express "private IPs only" or
// "via Tor only"; that is enforced in code (src/net/router.ts is the single
// place network requests are made). http:/https: are needed for your own
// node on this machine/LAN, and for Tor Browser mode.
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self' ws: wss: https: http: data:",
  "img-src 'self' data: blob:",
  "style-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function cspMeta(): Plugin {
  return {
    name: 'xtw-csp-meta',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
    },
  };
}

// The wallet engine runs in a worker, which gets its own policy from its
// response headers (a page's <meta> policy doesn't reach workers). It needs no
// network at all: wallet2's requests are handed to the page's router.
const WORKER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' data:";

/**
 * For hosts that read a Netlify-style `_headers` file (Codeberg Pages): real
 * security headers, including the ones a <meta> tag can't set. Built only
 * when PAGES_BASE is set to the site's path, e.g. PAGES_BASE=/monero-web/.
 */
function pagesHeaders(): Plugin {
  return {
    name: 'xtw-pages-headers',
    apply: 'build',
    generateBundle() {
      const raw = process.env.PAGES_BASE;
      if (!raw) return;
      const base = `/${raw.replace(/^\/+|\/+$/g, '')}/`.replace('//', '/');
      const page = [
        `  Content-Security-Policy: ${CSP}; frame-ancestors 'none'`,
        '  X-Frame-Options: DENY',
        '  Referrer-Policy: no-referrer',
        '  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=(), interest-cohort=()',
      ];
      const worker = [`  Content-Security-Policy: ${WORKER_CSP}`, '  Referrer-Policy: no-referrer'];
      const source = [
        '# Security headers (git-pages / Codeberg Pages). The first matching rule applies.',
        `${base}wallet.worker.js`, ...worker,
        `${base}vendor/*`, ...worker,
        `${base}*`, ...page,
        '',
      ].join('\n');
      this.emitFile({ type: 'asset', fileName: '_headers', source });
    },
  };
}

// GitHub Pages runs Jekyll, which drops files whose names start with "_".
const noUnderscore = (name: string) => name.replace(/^_+/, '');

export default defineConfig({
  base: './',
  plugins: [cspMeta(), pagesHeaders()],
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsInlineLimit: 0,
    sourcemap: false,
    chunkSizeWarningLimit: 6000,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: (chunk) => `assets/${noUnderscore(chunk.name)}-[hash].js`,
        assetFileNames: (asset) => `assets/${noUnderscore((asset.names?.[0] ?? 'asset').replace(/\.[^.]+$/, ''))}-[hash][extname]`,
      },
    },
  },
  // keep tor-js un-prebundled so its `new URL('…wasm', import.meta.url)` resolves
  optimizeDeps: { exclude: ['tor-js'] },
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1' },
});
