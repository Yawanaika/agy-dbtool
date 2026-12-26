#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPluginCli } from 'agy-plugin-kit/cli';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');

runPluginCli({
  pluginName: 'agy-dbtool',
  displayName: 'AGY DB Tool',
  tagline: 'Dedicated Antigravity (AGY) multi-database plugin',
  pkgRoot: PKG_ROOT,
  bundleEntries: [
    'plugin.json',
    'mcp_config.json',
    'package.json',
    'package-lock.json',
    'README.md',
    'README.zh.md',
    'CHANGELOG.md',
    'LICENSE',
    'assets',
    'rules',
    'skills',
    'dist',
    'bin',
  ],
});
