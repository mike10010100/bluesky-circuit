import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * Automated Cold-Load Bundle Budget & Lazy-Boundary Regression Gate.
 *
 * Enforces hard ceilings on Blue Sky Circuit's cold-load JS/CSS entry bundles and guarantees
 * that heavy on-demand studios, P2P networking, haptics, audio, and OAuth chunks never leak back
 * into `dist/assets/index-*.js` or `<link rel="modulepreload">` in `dist/index.html`.
 */

const DIST_DIR = resolve(process.cwd(), 'dist');
const ASSETS_DIR = resolve(DIST_DIR, 'assets');

const BUDGETS = {
  entryJsRawKb: 360,
  entryJsGzipKb: 118,
  entryCssRawKb: 72,
  entryCssGzipKb: 16,
  workerJsRawKb: 135,
};

const LAZY_ONLY_PRELOAD_PREFIXES = [
  'three-',
  'renderer-',
  'trackForge-',
  'p2pSession-',
  'p2pController-',
  'modalControllers-',
  'dialogs-',
  'hud-',
  'trackMesh-',
  'stuntMesh-',
  'controlsDialog-',
  'haptics-',
  'soundEngine-',
  'touchControls-',
  'drandDaily-',
  'atproto-',
];

const FORBIDDEN_IN_ENTRY_JS = [
  { label: 'ui/trackForge.ts', needle: 'TRACK FORGE STUDIO' },
  { label: 'ui/controlsDialog.ts', needle: 'PS5 HAPTICS LAB' },
  { label: 'input/dualsenseTriggers.ts', needle: 'DualSense Edge' },
  { label: 'net/p2pSession.ts', needle: 'Only the room host can start the live race' },
  { label: '@mike10010100/skymatch', needle: 'com.mike10010100.skymatch.lobby' },
  { label: 'ui/dialogs.ts', needle: 'LEADERBOARD & GHOSTS' },
  { label: 'render/stuntMesh.ts', needle: 'buildStuntTrackVisuals' },
];

function kb(bytes) {
  return bytes / 1024;
}

function fmtKb(bytes) {
  return `${kb(bytes).toFixed(2)} kB`;
}

const files = readdirSync(ASSETS_DIR);
const entryJsName = files.find((f) => /^index-[A-Za-z0-9_-]+\.js$/.test(f));
const entryCssName = files.find((f) => /^index-[A-Za-z0-9_-]+\.css$/.test(f));
const workerJsName = files.find((f) => /^replayVerifyWorker-[A-Za-z0-9_-]+\.js$/.test(f));

if (!entryJsName || !entryCssName) {
  console.error('FAIL — Missing dist/assets/index-*.js or index-*.css. Run `npm run build` first.');
  process.exit(1);
}

const entryJsBuf = readFileSync(resolve(ASSETS_DIR, entryJsName));
const entryCssBuf = readFileSync(resolve(ASSETS_DIR, entryCssName));
const entryJsGzip = gzipSync(entryJsBuf, { level: 9 }).byteLength;
const entryCssGzip = gzipSync(entryCssBuf, { level: 9 }).byteLength;

console.log('Blue Sky Circuit Cold-Load Bundle Budget Audit:');
console.log(
  `  Entry JS   (${entryJsName}): ${fmtKb(entryJsBuf.byteLength)} raw (limit ${BUDGETS.entryJsRawKb} kB) | ${fmtKb(entryJsGzip)} gzip (limit ${BUDGETS.entryJsGzipKb} kB)`,
);
console.log(
  `  Entry CSS  (${entryCssName}): ${fmtKb(entryCssBuf.byteLength)} raw (limit ${BUDGETS.entryCssRawKb} kB) | ${fmtKb(entryCssGzip)} gzip (limit ${BUDGETS.entryCssGzipKb} kB)`,
);

const failures = [];

if (kb(entryJsBuf.byteLength) > BUDGETS.entryJsRawKb) {
  failures.push(
    `Entry JS raw size (${fmtKb(entryJsBuf.byteLength)}) exceeds budget (${BUDGETS.entryJsRawKb} kB)`,
  );
}
if (kb(entryJsGzip) > BUDGETS.entryJsGzipKb) {
  failures.push(
    `Entry JS gzip size (${fmtKb(entryJsGzip)}) exceeds budget (${BUDGETS.entryJsGzipKb} kB)`,
  );
}
if (kb(entryCssBuf.byteLength) > BUDGETS.entryCssRawKb) {
  failures.push(
    `Entry CSS raw size (${fmtKb(entryCssBuf.byteLength)}) exceeds budget (${BUDGETS.entryCssRawKb} kB)`,
  );
}
if (kb(entryCssGzip) > BUDGETS.entryCssGzipKb) {
  failures.push(
    `Entry CSS gzip size (${fmtKb(entryCssGzip)}) exceeds budget (${BUDGETS.entryCssGzipKb} kB)`,
  );
}

if (workerJsName) {
  const workerBuf = readFileSync(resolve(ASSETS_DIR, workerJsName));
  console.log(
    `  Replay Wkr (${workerJsName}): ${fmtKb(workerBuf.byteLength)} raw (limit ${BUDGETS.workerJsRawKb} kB)`,
  );
  if (kb(workerBuf.byteLength) > BUDGETS.workerJsRawKb) {
    failures.push(
      `Replay Web Worker size (${fmtKb(workerBuf.byteLength)}) exceeds budget (${BUDGETS.workerJsRawKb} kB)`,
    );
  }
}

const entryJsText = entryJsBuf.toString('utf8');
for (const { label, needle } of FORBIDDEN_IN_ENTRY_JS) {
  if (entryJsText.includes(needle)) {
    failures.push(`Lazy-only module leaked into ${entryJsName}: ${label} (matched "${needle}")`);
  }
}

const indexHtml = readFileSync(resolve(DIST_DIR, 'index.html'), 'utf8');
const preloads = [...indexHtml.matchAll(/(?:href|src)="\.\/assets\/([^"]+)"/g)].map((m) => m[1]);
for (const asset of preloads) {
  if (LAZY_ONLY_PRELOAD_PREFIXES.some((prefix) => asset.startsWith(prefix))) {
    failures.push(`dist/index.html eagerly preloads lazy-only chunk: ${asset}`);
  }
}

if (failures.length > 0) {
  console.error('\nFAIL — Bundle budget regression detected:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log('\nPASS — Cold-load bundle sizes and lazy-chunk boundaries within budget.');
