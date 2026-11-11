import { defineConfig, type Plugin } from 'vite';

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

// GitHub Pages runs Jekyll, which drops files whose names start with "_".
const noUnderscore = (name: string) => name.replace(/^_+/, '');

export default defineConfig({
  base: './',
  plugins: [cspMeta()],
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
