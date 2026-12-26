import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import * as fs from 'node:fs';
import * as path from 'node:path';

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as { version?: string };

export default defineConfig({
  root: path.resolve(__dirname, 'src/app'),
  plugins: [react(), viteSingleFile()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? '1.1.0'),
  },
  resolve: {
    dedupe: ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/sdk', 'zod'],
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/app'),
    emptyOutDir: true,
    assetsInlineLimit: 100000000,
    cssCodeSplit: false,
    target: 'es2022',
  },
});
