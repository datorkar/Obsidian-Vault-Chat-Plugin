import esbuild from 'esbuild';
import { builtinModules } from 'node:module';

const watch = process.argv.includes('--watch');

const banner = `'use strict';
/*
 * Vault Chat — chat with your Obsidian vault using local models.
 * This file is generated from src/ by esbuild (npm run build). Edit the source, not this file.
 */`;

const ctx = await esbuild.context({
  entryPoints: ['src/main.js'],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2021',
  external: ['obsidian', 'electron', ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  outfile: 'main.js',
  banner: { js: banner },
  // Obsidian accepts either shape; keep `module.exports = Plugin` plus `_internals` like before.
  footer: { js: 'module.exports = Object.assign(module.exports.default, { _internals: module.exports._internals });' },
  logLevel: 'info',
  legalComments: 'inline',
  keepNames: true,
});

if (watch) await ctx.watch();
else { await ctx.rebuild(); await ctx.dispose(); }
