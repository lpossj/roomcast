import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const browserRoomCrypto = {
  name: 'browser-room-crypto',
  transform(source, id) {
    if (!id.replaceAll('\\', '/').endsWith('/server/rooms.mjs')) return null;
    const rewritten = source
      .replace("import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';", "import { Buffer, createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from '../src/browser-node-crypto.js';")
      .replace("import { promisify } from 'node:util';", "import { promisify } from '../src/browser-node-crypto.js';");
    if (rewritten === source || /(?:from|require\()\s*['"]node:(?:crypto|util)['"]/.test(rewritten)) {
      throw new Error('browser-room-crypto: 未能替换 server/rooms.mjs 的 node:crypto / node:util 导入；浏览器房间服务会静默打包 Node 内置模块。请同步更新 vite.config.js 与 src/browser-node-crypto.js。');
    }
    return rewritten;
  },
};
export default defineConfig({
  base: './',
  plugins: [react(), browserRoomCrypto],
  define: { __ROOMCAST_VERSION__: JSON.stringify(version) },
  server: { proxy: { '/api': 'http://127.0.0.1:3210', '/socket.io': { target: 'http://127.0.0.1:3210', ws: true }, '/media': 'http://127.0.0.1:3210' } },
  build: { outDir: 'dist', sourcemap: false },
});
