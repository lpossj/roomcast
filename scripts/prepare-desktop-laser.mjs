import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

await build({
  entryPoints: [fileURLToPath(new URL('../electron/desktop-laser-renderer.mjs', import.meta.url))],
  outfile: fileURLToPath(new URL('../electron/desktop-laser-renderer.js', import.meta.url)),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
});
