import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Tiered V8 Test Coverage Reporter & Regression Ratchet.
 *
 * Reads `coverage/coverage-summary.json` produced by `npm run test:coverage` and enforces
 * separate floors following the Testing Trophy:
 *   1. Core Pure Logic lines & branches (physics, spline, AI, stunts, crypto proofs,
 *      ATProto/PDS storage, Track Forge codec, Cloudflare Referee Worker, binary P2P
 *      protocol/interpolator, input bindings, DualSense HID & haptics)
 *   2. Individual core domain floors (`src/sim/`, `src/storage/`, `referee-worker/src/`)
 *   3. Overall repository floor (which includes Three.js WebGL2 renderers, WebAudio, and DOM UI
 *      covered directly by real Chromium Playwright E2E suites)
 *
 * When `GITHUB_STEP_SUMMARY` is set, appends a formatted Markdown breakdown table for PRs.
 *
 * Usage:
 *   node scripts/coverage-check.mjs           # Print breakdown + write GitHub summary
 *   node scripts/coverage-check.mjs --check   # Also enforce ratchet floors in CI
 */

const CHECK_MODE = process.argv.includes('--check');

// Overall floor calibrated for post-skygame extraction (shared input/ATProto primitives now
// tested inside @mike10010100/skygame-*), while Core Pure Logic & Storage floors are ratcheted UP.
const FLOORS = {
  overallLinesPct: 28.5,
  coreLogicLinesPct: 95.0,
  coreLogicBranchesPct: 88.0,
  simLinesPct: 95.0,
  storageLinesPct: 92.0,
  refereeWorkerLinesPct: 95.0,
};

const NET_PURE_FILES = new Set(['src/net/protocol.ts', 'src/net/remoteInterpolator.ts']);
const INPUT_PURE_FILES = new Set([
  'src/input/bindings.ts',
  'src/input/dualsenseTriggers.ts',
  'src/input/gamepadNav.ts',
  'src/input/haptics.ts',
]);

const summaryPath = resolve(process.cwd(), 'coverage', 'coverage-summary.json');
const raw = JSON.parse(readFileSync(summaryPath, 'utf8'));
const total = raw.total;

function normalizeRelPath(absPath) {
  const normalized = absPath.replaceAll('\\', '/');
  const root = `${process.cwd().replaceAll('\\', '/').replace(/\/$/, '')}/`;
  return normalized.startsWith(root) ? normalized.slice(root.length) : normalized;
}

function isPureSimFile(rel) {
  return rel.startsWith('src/sim/') && !rel.endsWith('Worker.ts') && !rel.endsWith('Client.ts');
}

function isCoreLogicFile(rel) {
  if (rel.startsWith('referee-worker/src/')) return true;
  if (isPureSimFile(rel)) return true;
  if (rel.startsWith('src/storage/')) return true;
  if (NET_PURE_FILES.has(rel)) return true;
  if (INPUT_PURE_FILES.has(rel)) return true;
  return false;
}

function aggregate(predicate) {
  let covered = 0;
  let count = 0;
  let branchCovered = 0;
  let branchTotal = 0;
  let files = 0;
  for (const [file, metrics] of Object.entries(raw)) {
    if (file === 'total') continue;
    const rel = normalizeRelPath(file);
    if (!predicate(rel)) continue;
    covered += metrics.lines.covered;
    count += metrics.lines.total;
    branchCovered += metrics.branches.covered;
    branchTotal += metrics.branches.total;
    files += 1;
  }
  const pct = count > 0 ? (covered / count) * 100 : 100;
  const branchPct = branchTotal > 0 ? (branchCovered / branchTotal) * 100 : 100;
  return { covered, total: count, branchCovered, branchTotal, files, pct, branchPct };
}

const coreLogic = aggregate(isCoreLogicFile);
const simPure = aggregate(isPureSimFile);
const storage = aggregate((rel) => rel.startsWith('src/storage/'));
const refereeWorker = aggregate((rel) => rel.startsWith('referee-worker/src/'));
const netPure = aggregate((rel) => NET_PURE_FILES.has(rel));
const inputPure = aggregate((rel) => INPUT_PURE_FILES.has(rel));

console.log('Blue Sky Circuit V8 Coverage Audit:');
console.log(
  `  Overall Repo      : ${total.lines.pct.toFixed(2)}% lines (${total.lines.covered}/${total.lines.total}) | ${total.branches.pct.toFixed(2)}% branches | ${total.functions.pct.toFixed(2)}% funcs  [floor >= ${FLOORS.overallLinesPct}%]`,
);
console.log(
  `  Core Pure Logic   : ${coreLogic.pct.toFixed(2)}% lines (${coreLogic.covered}/${coreLogic.total}) | ${coreLogic.branchPct.toFixed(2)}% branches across ${coreLogic.files} files  [floors >= ${FLOORS.coreLogicLinesPct}% lines, >= ${FLOORS.coreLogicBranchesPct}% branches]`,
);
console.log(
  `    ├─ src/sim      : ${simPure.pct.toFixed(2)}% lines (${simPure.covered}/${simPure.total}) | ${simPure.branchPct.toFixed(2)}% branches  [floor >= ${FLOORS.simLinesPct}%]`,
);
console.log(
  `    ├─ src/storage  : ${storage.pct.toFixed(2)}% lines (${storage.covered}/${storage.total}) | ${storage.branchPct.toFixed(2)}% branches  [floor >= ${FLOORS.storageLinesPct}%]`,
);
console.log(
  `    ├─ referee-wkr  : ${refereeWorker.pct.toFixed(2)}% lines (${refereeWorker.covered}/${refereeWorker.total}) | ${refereeWorker.branchPct.toFixed(2)}% branches  [floor >= ${FLOORS.refereeWorkerLinesPct}%]`,
);
console.log(
  `    ├─ src/net      : ${netPure.pct.toFixed(2)}% lines (${netPure.covered}/${netPure.total}) | ${netPure.branchPct.toFixed(2)}% branches`,
);
console.log(
  `    └─ src/input    : ${inputPure.pct.toFixed(2)}% lines (${inputPure.covered}/${inputPure.total}) | ${inputPure.branchPct.toFixed(2)}% branches`,
);

if (process.env.GITHUB_STEP_SUMMARY) {
  const md = [
    '### Blue Sky Circuit · V8 Coverage Summary',
    '| Scope | Covered | Total | Lines % | Branches % | Floor |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    `| **Core Pure Logic** (\`${coreLogic.files}\` files) | ${coreLogic.covered} | ${coreLogic.total} | **${coreLogic.pct.toFixed(2)}%** | **${coreLogic.branchPct.toFixed(2)}%** | >= ${FLOORS.coreLogicLinesPct}% / >= ${FLOORS.coreLogicBranchesPct}% |`,
    `| \`src/sim/\` (pure) | ${simPure.covered} | ${simPure.total} | ${simPure.pct.toFixed(2)}% | ${simPure.branchPct.toFixed(2)}% | >= ${FLOORS.simLinesPct}% |`,
    `| \`src/storage/\` | ${storage.covered} | ${storage.total} | ${storage.pct.toFixed(2)}% | ${storage.branchPct.toFixed(2)}% | >= ${FLOORS.storageLinesPct}% |`,
    `| \`referee-worker/src/\` | ${refereeWorker.covered} | ${refereeWorker.total} | ${refereeWorker.pct.toFixed(2)}% | ${refereeWorker.branchPct.toFixed(2)}% | >= ${FLOORS.refereeWorkerLinesPct}% |`,
    `| \`src/net/\` (protocol + interp) | ${netPure.covered} | ${netPure.total} | ${netPure.pct.toFixed(2)}% | ${netPure.branchPct.toFixed(2)}% | — |`,
    `| \`src/input/\` (pure + HID + haptics) | ${inputPure.covered} | ${inputPure.total} | ${inputPure.pct.toFixed(2)}% | ${inputPure.branchPct.toFixed(2)}% | — |`,
    `| **Overall Repo** (incl. Three.js & UI) | ${total.lines.covered} | ${total.lines.total} | **${total.lines.pct.toFixed(2)}%** | ${total.branches.pct.toFixed(2)}% | >= ${FLOORS.overallLinesPct}% |`,
    '',
  ].join('\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}

if (CHECK_MODE) {
  const failures = [];
  if (total.lines.pct < FLOORS.overallLinesPct) {
    failures.push(
      `Overall line coverage (${total.lines.pct.toFixed(2)}%) fell below floor (${FLOORS.overallLinesPct}%)`,
    );
  }
  if (coreLogic.pct < FLOORS.coreLogicLinesPct) {
    failures.push(
      `Core pure-logic line coverage (${coreLogic.pct.toFixed(2)}%) fell below floor (${FLOORS.coreLogicLinesPct}%)`,
    );
  }
  if (coreLogic.branchPct < FLOORS.coreLogicBranchesPct) {
    failures.push(
      `Core pure-logic branch coverage (${coreLogic.branchPct.toFixed(2)}%) fell below floor (${FLOORS.coreLogicBranchesPct}%)`,
    );
  }
  if (simPure.pct < FLOORS.simLinesPct) {
    failures.push(
      `src/sim/ line coverage (${simPure.pct.toFixed(2)}%) fell below floor (${FLOORS.simLinesPct}%)`,
    );
  }
  if (storage.pct < FLOORS.storageLinesPct) {
    failures.push(
      `src/storage/ line coverage (${storage.pct.toFixed(2)}%) fell below floor (${FLOORS.storageLinesPct}%)`,
    );
  }
  if (refereeWorker.pct < FLOORS.refereeWorkerLinesPct) {
    failures.push(
      `referee-worker/src/ line coverage (${refereeWorker.pct.toFixed(2)}%) fell below floor (${FLOORS.refereeWorkerLinesPct}%)`,
    );
  }
  if (failures.length > 0) {
    console.error('\nFAIL — Test coverage regressed below ratchet floor:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('\nPASS — Overall and core pure-logic coverage meet all ratchet floors.');
}
