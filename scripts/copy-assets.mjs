// Copies the prebuilt monero-ts web worker (wallet2 compiled to WASM) into
// public/vendor so it is served from our own origin (no CDN).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules', 'monero-ts', 'dist', 'monero.worker.js');
const dstDir = path.join(root, 'public', 'vendor');
fs.mkdirSync(dstDir, { recursive: true });
fs.copyFileSync(src, path.join(dstDir, 'monero.worker.js'));
const lic = path.join(root, 'node_modules', 'monero-ts', 'dist', 'monero.worker.js.LICENSE.txt');
if (fs.existsSync(lic)) fs.copyFileSync(lic, path.join(dstDir, 'monero.worker.js.LICENSE.txt'));
console.log('copied monero.worker.js ->', path.relative(root, dstDir));
