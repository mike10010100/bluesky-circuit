#!/usr/bin/env node
/**
 * Cloudflare Referee Worker ESM Bundle Gate.
 *
 * Bundles `referee-worker/src/index.ts` via Vite's bundled `esbuild` CLI
 * (`--platform=neutral --format=esm --target=es2022 --minify`) and enforces:
 *   1. Zero external/Node.js runtime imports (pure Cloudflare Workers Web Crypto APIs only)
 *   2. Minified ESM bundle stays within the Workers Free Plan size budget (<= 24 kB)
 *   3. Default fetch handler export is present
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'referee-worker', 'src', 'index.ts');
const ESBUILD_BIN = path.join(
  ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild',
);
const MAX_MINIFIED_KB = 24;

const code = execFileSync(
  ESBUILD_BIN,
  [
    ENTRY,
    '--bundle',
    '--minify',
    '--format=esm',
    '--platform=neutral',
    '--target=es2022',
    '--main-fields=module,main',
  ],
  { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
);

const sizeKb = Buffer.byteLength(code, 'utf8') / 1024;
const failures = [];

if (/\b(?:import|require)\s*\(?["']node:/.test(code) || /^\s*import\s+/m.test(code)) {
  failures.push('Worker bundle contains external or Node.js runtime imports');
}
if (!/export\s*\{[^}]*\bas\s+default\b/.test(code) && !/export\s+default\b/.test(code)) {
  failures.push('Worker bundle is missing ESM default export');
}
if (sizeKb > MAX_MINIFIED_KB) {
  failures.push(`Worker bundle ${sizeKb.toFixed(2)} kB exceeds ${MAX_MINIFIED_KB} kB budget`);
}

console.log(
  `Referee Worker ESM Bundle Check: ${sizeKb.toFixed(2)} kB minified (limit ${MAX_MINIFIED_KB} kB)`,
);

if (failures.length > 0) {
  console.error('FAIL — Referee Worker bundle gate failed:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log('PASS — Referee Worker bundles cleanly with zero Node.js dependencies.');
