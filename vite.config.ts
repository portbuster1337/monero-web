import { defineConfig, type Plugin } from 'vite';

// The companion server (npm start) provides the Tor bridge and local-node
// proxy; during `vite dev` we forward those paths to it.
const companion = process.env.XTW_COMPANION || 'http://127.0.0.1:8787';

// Fallback CSP for static hosting. The companion server sends a stricter one
// as a header (both are enforced; the stricter wins).
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self' ws: wss: data:",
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
  },
  // keep tor-js un-prebundled so its `new URL('…wasm', import.meta.url)` resolves
  optimizeDeps: { exclude: ['tor-js'] },
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': { target: companion, changeOrigin: false },
      '/tor': { target: companion.replace(/^http/, 'ws'), ws: true, changeOrigin: false },
    },
  },
});
