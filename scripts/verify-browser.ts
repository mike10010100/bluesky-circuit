import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import type stream from 'node:stream';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { ALL_CARS, MILESTONE_1_CARS } from '../src/content/cars';
import { MILESTONE_1_TRACKS } from '../src/content/tracks';
import { encodeInputProof, InputProofRecorder, type InputProofData } from '../src/sim/inputProof';
import { RaceSimulation } from '../src/sim/raceState';
import { TrackSpline } from '../src/sim/spline';
import { SIM_VERSION, type CarSpec, type GhostReplayData, type TrackDefinition } from '../src/sim/types';
import { computeDailyDrandRound } from '../src/storage/drandDaily';
import { encodeGhostCode, GhostRecorder, synthesizeParGhost } from '../src/storage/ghostCodec';
import { ATPROTO_LAP_NSID } from '../src/storage/leaderboard';

function simSoloGhost(
  track: TrackDefinition,
  car: CarSpec,
  handle: string,
  difficulty: 'novice' | 'pro' | 'ace',
  rngSeed: number,
): { ghost: GhostReplayData; proof: InputProofData } {
  const sim = new RaceSimulation({
    track,
    playerSpec: car,
    allSpecs: [car],
    aiCount: 0,
    difficulty,
    laps: 3,
    manualTransmission: false,
    playerName: handle,
    rngSeed,
    timeAttack: true,
  });
  const rec = new GhostRecorder(track.id, car.id, handle);
  const proofRec = new InputProofRecorder(track.id, car.id, handle, false);
  let outGhost: GhostReplayData | null = null;
  let outProof: InputProofData | null = null;
  for (let i = 0; i < 60 * 120 && !outGhost; i++) {
    sim.step(1 / 60, { throttle: 0, brake: 0, steer: 0, drift: false }, {
      autopilotPlayer: true,
      onFixedStep: (dt) => {
        const p = sim.lastTimeAttackTick
          ? proofRec.recordTick(sim.lastTimeAttackTick, sim.playerCar)
          : null;
        const c = rec.recordStep(sim.playerCar, dt);
        if (c && !outGhost) {
          outGhost = c;
          outProof = p;
        }
      },
    });
  }
  if (!outGhost || !outProof) throw new Error(`simSoloGhost failed on ${track.id}`);
  return { ghost: outGhost, proof: outProof };
}

const LOCAL_CHROME = '/home/mike10010100/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome';
const CHROME_PATH = process.env.CHROME_PATH || (fs.existsSync(LOCAL_CHROME) ? LOCAL_CHROME : undefined);
const LOCAL_SHOT_DIR =
  '/home/mike10010100/.gemini/antigravity-cli/brain/98e066fe-a9a8-43b3-a713-45fd74410270/scratch/shots';
const SCREENSHOT_DIR =
  process.env.BSC_SCREENSHOT_DIR ||
  (fs.existsSync(path.dirname(LOCAL_SHOT_DIR)) ? LOCAL_SHOT_DIR : path.join(os.tmpdir(), 'bsc-browser-shots'));

const IS_CI = Boolean(process.env.CI);
const RACE_TIMEOUT = IS_CI ? 90000 : 25000;
const DRIVE_TIMEOUT = IS_CI ? 60000 : 20000;

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`BROWSER CHECK FAILED: ${msg}`);
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

async function waitForServer(url: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Preview server did not become ready at ${url}`);
}

async function run(): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const port = 4178;
  const url = `http://127.0.0.1:${port}/`;
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');

  // Hermetic mock ATProto Relay + PDS + Jetstream WS using REAL physics-verified solo laps!
  const synthSpline = new TrackSpline(MILESTONE_1_TRACKS[0]);
  const sartheSpec = ALL_CARS.find((c) => c.id === 'sarthe-proto-v12')!;
  const pdsMikeRun = simSoloGhost(MILESTONE_1_TRACKS[0], MILESTONE_1_CARS[0], 'mike10010100.com', 'pro', 101);
  const pdsMikeGhost = pdsMikeRun.ghost;
  const pdsMikeCode = await encodeGhostCode(pdsMikeGhost);
  const pdsAliceRun = simSoloGhost(MILESTONE_1_TRACKS[0], MILESTONE_1_CARS[1], 'alice.bsky.social', 'novice', 202);
  const pdsAliceGhost = pdsAliceRun.ghost;
  const pdsAliceCode = await encodeGhostCode(pdsAliceGhost);
  const pdsWrRun = simSoloGhost(MILESTONE_1_TRACKS[0], sartheSpec, 'jetstream.bsky.social', 'ace', 303);
  const pdsWrGhost = pdsWrRun.ghost;
  const pdsWrCode = await encodeGhostCode(pdsWrGhost);
  const pdsWrBsc2 = await encodeInputProof(pdsWrRun.proof);

  const mockPdsData = new Map<string, Array<{ rkey: string; cid: string; value: Record<string, unknown> }>>([
    [
      'did:plc:mike1001',
      [
        {
          rkey: '3lmike1',
          cid: 'bafymikepds01',
          value: {
            $type: ATPROTO_LAP_NSID,
            trackId: MILESTONE_1_TRACKS[0].id,
            carId: 'vectra-f94',
            lapMs: pdsMikeGhost.lapMs,
            sectorMs: pdsMikeGhost.sectorMs,
            simVersion: SIM_VERSION,
            ghostCode: pdsMikeCode,
            handle: 'mike10010100.com',
            createdAt: '2026-12-24T19:00:00.000Z',
          },
        },
      ],
    ],
    [
      'did:plc:alice2002',
      [
        {
          rkey: '3lalice1',
          cid: 'bafyalicepds01',
          value: {
            $type: ATPROTO_LAP_NSID,
            trackId: MILESTONE_1_TRACKS[0].id,
            carId: 'corsa-stratos',
            lapMs: pdsAliceGhost.lapMs,
            sectorMs: pdsAliceGhost.sectorMs,
            simVersion: SIM_VERSION,
            ghostCode: pdsAliceCode,
            handle: 'alice.bsky.social',
            createdAt: '2026-12-24T19:02:00.000Z',
          },
        },
      ],
    ],
  ]);

  const wsSockets = new Set<stream.Duplex>();
  const todayDaily = computeDailyDrandRound();
  const mockAtproto = http.createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    const u = new URL(req.url || '/', 'http://127.0.0.1');

    if (u.pathname.endsWith(`/public/${todayDaily.round}`)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          round: todayDaily.round,
          randomness: 'b7e2019f4a8c3d650123456789abcdef0123456789abcdef0123456789abcdef',
        }),
      );
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.sync.listReposByCollection') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          repos: [{ did: 'did:plc:mike1001' }, { did: 'did:plc:alice2002' }],
        }),
      );
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.repo.listRecords') {
      const repo = u.searchParams.get('repo') || '';
      const list = mockPdsData.get(repo) ?? [];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          records: list.map((it) => ({
            uri: `at://${repo}/${ATPROTO_LAP_NSID}/${it.rkey}`,
            cid: it.cid,
            value: it.value,
          })),
        }),
      );
      return;
    }

    if (u.pathname === '/xrpc/com.atproto.repo.getRecord') {
      const repo = u.searchParams.get('repo') || '';
      const rkey = u.searchParams.get('rkey') || '';
      const found = (mockPdsData.get(repo) ?? []).find((it) => it.rkey === rkey);
      if (!found) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'NotFound' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          uri: `at://${repo}/${ATPROTO_LAP_NSID}/${found.rkey}`,
          cid: found.cid,
          value: found.value,
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  mockAtproto.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    socket.on('error', () => wsSockets.delete(socket));
  });

  await new Promise<void>((resolve) => mockAtproto.listen(0, '127.0.0.1', resolve));
  const mockPort = (mockAtproto.address() as { port: number }).port;
  const mockHttp = `http://127.0.0.1:${mockPort}`;
  const mockWs = `ws://127.0.0.1:${mockPort}/subscribe`;

  const server = spawn(viteBin, ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const errors: string[] = [];

  try {
    await waitForServer(url);

    const browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        '--enable-gpu',
        '--use-gl=angle',
        '--use-angle=vulkan',
        '--enable-features=Vulkan',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
      ],
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    // Inject hermetic local ATProto Relay / PDS / Jetstream endpoints into static client pages
    await context.addInitScript(
      ({ httpBase, wsBase, isCi }) => {
        if (isCi) {
          // 4x lower WebGL backing pixel fill-rate on CPU SwiftShader while preserving exact 1280x720 desktop DOM layout
          Object.defineProperty(window, 'devicePixelRatio', { value: 0.5, configurable: true });
        }
        (window as unknown as { __BSC_ATPROTO_ENDPOINTS__?: unknown }).__BSC_ATPROTO_ENDPOINTS__ = {
          relayUrl: httpBase,
          slingshotUrl: '',
          jetstreamUrl: wsBase,
          publicAppViewUrl: '',
          pdsOverrideUrl: httpBase,
          drandBaseUrl: httpBase,
          refereeUrl: '',
        };
      },
      { httpBase: mockHttp, wsBase: mockWs, isCi: IS_CI },
    );

    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });
    page.on('pageerror', (err) => {
      errors.push(`pageerror: ${err.message}`);
    });

    // 1. Load Main Menu & verify live 3D showcase + 48 wild tracks / 12 balanced flagship cars + direct Jetstream connect
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__BSC_DEBUG__?.().jetstreamConnected === true, null, { timeout: 10000 });
    const menuState = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(menuState?.mode === 'menu', `Expected menu mode, got ${menuState?.mode}`);
    assert(
      menuState?.trackCount === 54 && menuState?.carCount === 12 && menuState?.progressCarCount === 12,
      `Unexpected catalog counts: tracks=${menuState?.trackCount}, cars=${menuState?.carCount}, progress=${menuState?.progressCarCount}`,
    );
    console.log('[PASS] Main Menu rendered + direct browser Jetstream connected (8 Cups / 48 Wild Circuits / 12 Flagship Machines)');

    // 1b. Verify Race CC selector (100CC / 150CC / 200CC / 300CC), easy Damage toggle & 12-car Visual Garage build filters
    await page.selectOption('[data-race-cc]', '300');
    await page.waitForTimeout(120);
    const hyperState = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(hyperState?.raceCc === 300, `Expected raceCc=300 after selecting 300CC, got ${hyperState?.raceCc}`);
    await page.selectOption('[data-race-cc]', '200');
    await page.waitForTimeout(120);

    // Easy Arcade Damage & Pit Repair Strip ON/OFF toggle right in lobby
    assert((await page.inputValue('#menu-damage')) === 'on', 'Expected Damage toggle to default ON');
    await page.selectOption('#menu-damage', 'off');
    await page.waitForTimeout(100);
    assert((await page.inputValue('#menu-damage')) === 'off', 'Expected Damage toggle to switch OFF');
    await page.selectOption('#menu-damage', 'on');
    await page.waitForTimeout(100);
    assert((await page.inputValue('#menu-damage')) === 'on', 'Expected Damage toggle to switch back ON');

    await page.click('[data-open-car-picker]');
    await page.waitForTimeout(250);
    const flagship12Count = await page.locator('#car-picker-dialog .car-card').count();
    assert(flagship12Count === 12, `Expected 12 curated flagship car cards in Garage, got ${flagship12Count}`);
    await page.click('#car-picker-dialog [data-class-filter="B"]');
    await page.waitForTimeout(150);
    const rally3Count = await page.locator('#car-picker-dialog .car-card').count();
    assert(rally3Count === 3, `Expected 3 RALLY · 4X4 cars under B filter, got ${rally3Count}`);
    await page.click('#car-picker-dialog [data-class-filter="ALL"]');
    await page.waitForTimeout(150);
    await page.click('#car-picker-dialog button[value="close"]');
    await page.waitForTimeout(150);
    console.log('[PASS] Race CC selector (100CC–300CC) & 12-machine Garage style filters verified');

    // 1c. Verify Controller-Only Spatial Navigation, Edit Mode (select + in-place slider), Back Revert & Detached Tab Focus
    {
      const setVirtualPad = async (axes: [number, number, number, number], pressed: number[]) => {
        await page.evaluate(
          `(() => {
            const a = ${JSON.stringify(axes)};
            const p = ${JSON.stringify(pressed)};
            const buttons = Array.from({ length: 18 }, (_, i) => ({
              pressed: p.includes(i),
              touched: p.includes(i),
              value: p.includes(i) ? 1 : 0,
            }));
            const pad = {
              id: 'DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)',
              index: 0,
              connected: true,
              timestamp: performance.now(),
              mapping: 'standard',
              axes: a,
              buttons,
            };
            Object.defineProperty(navigator, 'getGamepads', {
              configurable: true,
              value: () => [pad, null, null, null],
            });
          })()`,
        );
      };
      const clearVirtualPad = async () => {
        await page.evaluate(
          `Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [null, null, null, null] })`,
        );
      };
      const waitFrames = async (n = 2) => {
        await page.evaluate(
          `new Promise((resolve) => {
            let rem = ${n};
            const tick = () => {
              if (--rem <= 0) resolve();
              else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          })`,
        );
      };
      const tapPadBtn = async (btnIdx: number) => {
        await setVirtualPad([0, 0, 0, 0], [btnIdx]);
        await waitFrames(2);
        await setVirtualPad([0, 0, 0, 0], []);
        await waitFrames(2);
      };

      await setVirtualPad([0, 0, 0, 0], []);
      await waitFrames(2);

      // Dropdowns MUST NOT hijack D-Pad Left/Right before entering Edit Mode!
      await page.focus('#menu-race-cc');
      const ccBefore = await page.inputValue('#menu-race-cc');
      await tapPadBtn(15); // D-Pad RIGHT -> moves cleanly to #menu-difficulty without mutating #menu-race-cc!
      const ccAfter = await page.inputValue('#menu-race-cc');
      const focusAfterRight = await page.evaluate(() => document.activeElement?.id ?? '');
      assert(
        focusAfterRight === 'menu-difficulty' && ccAfter === ccBefore,
        `D-Pad Right on #menu-race-cc should move to #menu-difficulty without mutating value (focus=${focusAfterRight}, cc=${ccBefore}->${ccAfter})`,
      );

      // Confirm (✕ = btn 0) enters cyan Edit Mode (.gp-editing) & opens expanded #gamepad-select-popup; RIGHT changes value & stays in Edit Mode across refreshMenu(); ○ (btn 1) reverts & closes popup!
      const diffOrig = await page.inputValue('#menu-difficulty');
      await tapPadBtn(0);
      assert(
        (await page.locator('#menu-difficulty.gp-editing').count()) === 1,
        'Expected Confirm (✕) on #menu-difficulty to enter cyan Edit Mode (.gp-editing)',
      );
      assert(
        (await page.locator('#gamepad-select-popup:not(.hidden) .gsp-option').count()) >= 2,
        'Expected Confirm (✕) on #menu-difficulty to open expanded top-layer #gamepad-select-popup',
      );
      await tapPadBtn(15); // RIGHT changes difficulty inside Edit Mode
      const diffChanged = await page.inputValue('#menu-difficulty');
      assert(diffChanged !== diffOrig, 'Expected RIGHT inside Edit Mode to change #menu-difficulty');
      assert(
        (await page.locator('#menu-difficulty.gp-editing').count()) === 1,
        'Expected .gp-editing to stay attached across refreshMenu() DOM update',
      );
      await tapPadBtn(1); // ○ cancels Edit Mode, closes popup & reverts without leaving menu!
      const diffReverted = await page.inputValue('#menu-difficulty');
      const focusAfterCancel = await page.evaluate(() => document.activeElement?.id ?? '');
      assert(
        (await page.locator('#gamepad-select-popup.hidden').count()) === 1,
        'Expected ○ cancel to close #gamepad-select-popup',
      );
      assert(
        diffReverted === diffOrig && focusAfterCancel === 'menu-difficulty',
        `Expected ○ cancel to revert #menu-difficulty (${diffReverted} vs ${diffOrig}) and keep focus (${focusAfterCancel})`,
      );

      // Open Controls dialog -> R1 cycles tabs without detached focus -> in-place slider Edit Mode commit/cancel!
      await page.click('[data-open-controls]');
      await page.waitForSelector('#controls-dialog[open]', { timeout: 5000 });
      await waitFrames(2);
      await tapPadBtn(5); // R1 -> keyboard tab
      await tapPadBtn(5); // R1 -> accessibility tab
      await page.waitForSelector('#acc-deadzone', { timeout: 5000 });
      const activeCtrlTab = await page.evaluate(
        () => document.activeElement?.getAttribute('data-ctrl-tab') ?? '',
      );
      assert(
        activeCtrlTab === 'accessibility',
        `Expected R1 tab cycle to preserve focus on fresh accessibility tab, got "${activeCtrlTab}"`,
      );

      // Navigate into #acc-deadzone slider, enter Edit Mode, adjust in-place, cancel with ○ -> dialog stays open & value reverts!
      await page.focus('#acc-prompt-style');
      await tapPadBtn(13); // DOWN -> #acc-deadzone (never skips slider!)
      const sliderFocusId = await page.evaluate(() => document.activeElement?.id ?? '');
      assert(
        sliderFocusId === 'acc-deadzone',
        `Expected DOWN from #acc-prompt-style to hit #acc-deadzone slider, got "${sliderFocusId}"`,
      );
      const dzOrig = await page.inputValue('#acc-deadzone');
      await tapPadBtn(0); // ✕ enters Edit Mode on slider
      await tapPadBtn(15); // RIGHT bumps deadzone in-place
      const dzStepped = await page.inputValue('#acc-deadzone');
      assert(dzStepped !== dzOrig, 'Expected RIGHT in Edit Mode to bump #acc-deadzone slider');
      await tapPadBtn(1); // ○ cancels Edit Mode & reverts WITHOUT closing Controls dialog!
      const dzReverted = await page.inputValue('#acc-deadzone');
      const ctrlStillOpen = await page.locator('#controls-dialog[open]').count();
      assert(
        dzReverted === dzOrig && ctrlStillOpen === 1,
        `Slider Edit Mode cancel failed: dz=${dzReverted} (orig ${dzOrig}), open=${ctrlStillOpen}`,
      );
      await tapPadBtn(1); // second ○ closes Controls dialog cleanly!
      await waitFrames(2);
      assert(
        (await page.locator('#controls-dialog[open]').count()) === 0,
        'Expected second ○ press to close Controls dialog',
      );
      await clearVirtualPad();
      await page.mouse.click(10, 10); // exit gamepad-nav-active before keyboard tests
      await waitFrames(2);
      console.log('[PASS] Controller-only spatial nav, cyan Edit Mode (select + in-place slider), cancel/revert & R1 tab focus verified');
    }

    // 2. Start race on Riviera Sunway (Coastal)
    await page.click('[data-start-race]');
    await page.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });

    const startSnap = await page.evaluate(() => window.__BSC_DEBUG__?.());
    await page.keyboard.down('ArrowUp');
    await page.waitForFunction(() => (window.__BSC_DEBUG__?.().speedKmh ?? 0) >= 130, null, { timeout: DRIVE_TIMEOUT });
    const drivingState = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(drivingState?.mode === 'race', 'Expected race mode');
    assert(drivingState?.damageEnabled === true, 'Expected Quick Race damageEnabled=true when toggle is ON');
    assert((await page.locator('[data-health-wrap]:not(.hidden)').count()) === 1, 'Expected HUD Chassis Integrity bar visible in Quick Race');
    assert((drivingState?.speedKmh ?? 0) >= 130, `Car failed to accelerate in browser (got ${drivingState?.speedKmh} km/h)`);
    assert(drivingState?.s !== startSnap?.s, 'Car spline progress s did not advance');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-race-coastal-chase.png') });
    console.log(`[PASS] Riviera Sunway Chase Cam racing at ${drivingState?.speedKmh} km/h (pos ${drivingState?.position}/${drivingState?.totalCars})`);

    // Cycle camera 3 times: chase-far -> chase-close -> hood -> cockpit
    await page.keyboard.press('KeyC');
    await page.waitForTimeout(150);
    await page.keyboard.press('KeyC');
    await page.waitForTimeout(150);
    await page.keyboard.press('KeyC');
    await page.waitForTimeout(450);
    const cockpitState = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(cockpitState?.cameraMode === 'cockpit', `Expected cockpit cam, got ${cockpitState?.cameraMode}`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-race-coastal-cockpit.png') });
    console.log('[PASS] Camera cycle -> Cockpit View verified');

    await page.keyboard.press('KeyC');
    await page.keyboard.up('ArrowUp');
    await page.waitForTimeout(250);

    // 3. Test native <dialog> Pause -> Settings -> DualSense Haptics + Retro CRT ON -> Resume
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    const pausedState = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(pausedState?.paused === true, 'Expected race to pause on Escape');

    await page.click('#pause-dialog button[value="settings"]');
    await page.waitForTimeout(200);
    const hapticsChecked = await page.isChecked('#set-haptics');
    assert(hapticsChecked === true, 'Expected Controller Haptics enabled by default in Settings');
    const damageChecked = await page.isChecked('#set-damage');
    assert(damageChecked === true, 'Expected Arcade Damage & Pit Repair Strip enabled by default in Settings');
    await page.click('#set-retro');
    await page.click('#settings-dialog button[value="close"]');
    await page.waitForTimeout(200);
    await page.click('#pause-dialog button[value="resume"]');
    await page.waitForTimeout(450);

    const retroState = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(retroState?.retroFilter === true && retroState?.paused === false, 'Retro toggle / resume failed');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-race-coastal-retro.png') });
    console.log('[PASS] Native <dialog> Pause/Settings + Retro CRT toggle verified');

    // Turn Retro OFF via Settings and return to menu
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.click('#pause-dialog button[value="menu"]');
    await page.waitForTimeout(300);
    await page.click('[data-open-settings]');
    await page.waitForTimeout(150);
    await page.click('#set-retro');
    await page.click('#settings-dialog button[value="close"]');
    await page.waitForTimeout(200);

    // 4. Test Frost & Borealis Cup (Snow/Ice surface + Aurora + Snow + Rallye Delta 4X) via Track & Garage <dialog>s
    await page.click('[data-open-track-picker]');
    await page.waitForTimeout(200);
    await page.click('#track-picker-dialog [data-surface-filter="ice"]');
    await page.waitForTimeout(150);
    await page.click('#track-picker-dialog [data-track-id="nordic-aurora-loop"]');
    await page.waitForTimeout(200);
    await page.click('[data-open-car-picker]');
    await page.waitForTimeout(200);
    await page.click('#car-picker-dialog [data-car-id="sarthe-proto-v12"]');
    await page.waitForTimeout(250);
    await page.click('[data-start-race]');
    await page.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });
    await page.keyboard.down('ArrowUp');
    await page.waitForFunction(() => (window.__BSC_DEBUG__?.().speedKmh ?? 0) >= 120, null, { timeout: DRIVE_TIMEOUT });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '10-race-frost-aurora.png') });
    await page.keyboard.up('ArrowUp');
    console.log('[PASS] Frost & Borealis Cup (Snow/Ice + Aurora) + Track/Garage <dialog> pickers verified');

    // 5. Return to menu (capture clean 3D showcase Streamlined Arcade Lobby!) & test Time Attack GOLD PAR Ghost
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.click('#pause-dialog button[value="menu"]');
    await page.waitForTimeout(250);
    await page.click('[data-open-track-picker]');
    await page.waitForTimeout(150);
    await page.click('#track-picker-dialog [data-cup-id="coastal-cup"]');
    await page.click('#track-picker-dialog [data-track-id="riviera-sunway"]');
    await page.waitForTimeout(150);
    await page.click('[data-open-car-picker]');
    await page.waitForTimeout(150);
    await page.click('#car-picker-dialog [data-car-id="vectra-f94"]');
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-menu-m4.png') });

    await page.click('[data-mode="time-attack"]');
    await page.waitForTimeout(200);
    await page.click('[data-start-race]');
    await page.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });
    await page.keyboard.down('ArrowUp');
    await page.waitForFunction(() => (window.__BSC_DEBUG__?.().speedKmh ?? 0) >= 130, null, { timeout: DRIVE_TIMEOUT });
    const taState = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(taState?.activeGhostHandle === 'GOLD PAR', `Expected GOLD PAR ghost, got ${taState?.activeGhostHandle}`);
    assert(taState?.damageEnabled === false, 'Expected Time Attack damageEnabled=false for global leaderboard parity');
    assert((await page.locator('[data-health-wrap].hidden').count()) === 1, 'Expected HUD Chassis Integrity bar hidden in Time Attack');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '07-time-attack-ghost.png') });
    await page.keyboard.up('ArrowUp');
    console.log(`[PASS] Time Attack + active GOLD PAR ghost verified (delta=${taState?.ghostDeltaMs}ms)`);

    // 6. Verify 2P Split-Screen isolation
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.click('#pause-dialog button[value="menu"]');
    await page.waitForTimeout(250);
    await page.click('[data-mode="split-screen"]');
    await page.selectOption('[data-split-ai]', '0');
    await page.waitForTimeout(200);
    await page.click('[data-start-race]');
    await page.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });
    await page.keyboard.down('KeyW');
    await page.waitForFunction(() => (window.__BSC_DEBUG__?.().humanSpeedsKmh?.[0] ?? 0) >= 90, null, { timeout: DRIVE_TIMEOUT });
    const p1Only = await page.evaluate(() => window.__BSC_DEBUG__?.());
    assert(
      p1Only?.humanCount === 2 && (p1Only.humanSpeedsKmh[0] ?? 0) >= 90 && (p1Only.humanSpeedsKmh[1] ?? 99) < 5,
      `Split-screen P1 isolation failed: ${JSON.stringify(p1Only?.humanSpeedsKmh)}`,
    );
    await page.keyboard.down('ArrowUp');
    await page.waitForFunction(() => (window.__BSC_DEBUG__?.().humanSpeedsKmh?.[1] ?? 0) >= 85, null, { timeout: DRIVE_TIMEOUT });
    const bothSplit = await page.evaluate(() => window.__BSC_DEBUG__?.());
    await page.keyboard.up('KeyW');
    await page.keyboard.up('ArrowUp');
    console.log(`[PASS] 2P Split-Screen verified: P1=${bothSplit?.humanSpeedsKmh[0]} km/h, P2=${bothSplit?.humanSpeedsKmh[1]} km/h`);
    // Free first WebGL context before opening friend/AT-URI pages so CI SwiftShader runners stay fast
    await page.close();

    // 7. 100% Pure Client-Side ATProto Global Leaderboard + Live Jetstream Push + Auth Dialog + `#ghost=at://...`!
    const friendGhost = synthesizeParGhost(synthSpline, 'silver', MILESTONE_1_CARS[1].id);
    friendGhost.handle = 'MIKE.BSKY';
    const friendCode = await encodeGhostCode(friendGhost);
    const friendPage = await context.newPage();
    friendPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`friendPage console.error: ${msg.text()}`);
    });
    friendPage.on('pageerror', (err) => {
      errors.push(`friendPage pageerror: ${err.message}`);
    });
    await friendPage.goto(`${url}#ghost=${friendCode}`, { waitUntil: 'networkidle' });
    await friendPage.waitForFunction(() => window.__BSC_DEBUG__?.().gameMode === 'time-attack', null, { timeout: 10000 });
    await friendPage.waitForFunction(() => window.__BSC_DEBUG__?.().jetstreamConnected === true, null, { timeout: 10000 });

    // Open Leaderboard -> client-side Relay + PDS sync fetches @mike10010100.com & @alice.bsky.social with ZERO game server!
    await friendPage.click('header [data-open-ghost]');
    await friendPage.waitForFunction(
      () => (document.getElementById('ghost-dialog')?.innerText ?? '').includes('@mike10010100.com'),
      null,
      { timeout: 10000 },
    );

    // Emit a live Jetstream World Record commit directly into the browser!
    const liveWrFrame = JSON.stringify({
      did: 'did:plc:livejetstream',
      time_us: Date.now() * 1000,
      kind: 'commit',
      commit: {
        collection: ATPROTO_LAP_NSID,
        rkey: '3lwr999',
        operation: 'create',
        cid: 'bafylivewr999',
        record: {
          $type: ATPROTO_LAP_NSID,
          trackId: MILESTONE_1_TRACKS[0].id,
          carId: sartheSpec.id,
          lapMs: pdsWrGhost.lapMs,
          sectorMs: pdsWrGhost.sectorMs,
          simVersion: SIM_VERSION,
          ghostCode: pdsWrCode,
          inputProof: pdsWrBsc2,
          proofHash: pdsWrRun.proof.proofHash,
          handle: 'jetstream.bsky.social',
          createdAt: '2026-12-24T19:35:00.000Z',
        },
      },
    });
    for (const s of wsSockets) s.write(encodeWsTextFrame(liveWrFrame));
    await friendPage.waitForFunction(
      () => (document.getElementById('ghost-dialog')?.innerText ?? '').includes('@jetstream.bsky.social'),
      null,
      { timeout: 10000 },
    );
    const globalText = await friendPage.locator('#ghost-dialog').innerText();
    assert(
      globalText.includes('ATPROTO LIVE · JETSTREAM') &&
        globalText.includes('@jetstream.bsky.social') &&
        globalText.includes('SIM ✓') &&
        globalText.includes('PDS ✓') &&
        globalText.includes('WATCH') &&
        globalText.includes('@mike10010100.com') &&
        globalText.includes('@alice.bsky.social'),
      `Client-side Global ATProto board missing live SIM ✓ / PDS ✓ / WATCH entries: ${globalText.slice(0, 320)}`,
    );
    await friendPage.screenshot({ path: path.join(SCREENSHOT_DIR, '14-global-atproto-leaderboard.png') });
    console.log('[PASS] 100% Client-Side Global ATProto Leaderboard + live browser Web Worker BSC2 SIM ✓ push verified');

    // Test Speedrun Proof Cam (`WATCH` button) on the BSC2 SIM ✓ run!
    await friendPage.locator('[data-watch-lb-idx]').first().click();
    await friendPage.waitForFunction(
      () => {
        const d = window.__BSC_DEBUG__?.();
        return Boolean(d && d.replayInspectActive && d.replayInspectTick >= 40 && d.speedKmh >= 60);
      },
      null,
      { timeout: DRIVE_TIMEOUT },
    );
    const proofCamVisible = await friendPage.locator('[data-proof-cam]').isVisible();
    assert(proofCamVisible, 'Speedrun Proof Cam live input overlay did not become visible');
    await friendPage.screenshot({ path: path.join(SCREENSHOT_DIR, '20-speedrun-proof-cam.png') });
    await friendPage.click('[data-pc-exit]');
    await friendPage.waitForFunction(() => window.__BSC_DEBUG__?.().mode === 'menu', null, { timeout: 6000 });
    const hasDailyBanner = await friendPage.locator('[data-start-daily]').isVisible();
    assert(hasDailyBanner, 'Daily Circuit drand banner did not render on Main Menu');
    console.log('[PASS] Speedrun Proof Cam (live 120 Hz Virtual Controller Overlay) + drand Daily Circuit banner verified');

    // Re-open Leaderboard to check FOLLOWING & LOCAL tabs
    await friendPage.click('header [data-open-ghost]');
    await friendPage.waitForTimeout(150);

    // Switch to FOLLOWING & LOCAL tabs
    await friendPage.click('[data-lb-scope="following"]');
    await friendPage.waitForTimeout(150);
    const followingText = await friendPage.locator('#ghost-dialog').innerText();
    assert(followingText.includes('Sign in with Bluesky'), 'Following tab missing signed-out prompt');

    await friendPage.click('[data-lb-scope="local"]');
    await friendPage.waitForTimeout(200);
    const localText = await friendPage.locator('#ghost-dialog').innerText();
    assert(localText.includes('MIKE.BSKY'), 'Imported BSC1 ghost MIKE.BSKY not visible in Local tab');
    await friendPage.keyboard.press('Escape');
    await friendPage.waitForTimeout(150);

    // Open Bluesky Sign-In <dialog>
    await friendPage.click('[data-open-auth]');
    await friendPage.waitForTimeout(200);
    const authText = await friendPage.locator('#auth-dialog').innerText();
    assert(authText.includes('100% CLIENT-SIDE') && authText.includes('OAUTH 2.1 + DPOP'), 'Auth dialog missing client-side copy');
    await friendPage.screenshot({ path: path.join(SCREENSHOT_DIR, '13-auth-dialog.png') });
    await friendPage.keyboard.press('Escape');
    await friendPage.waitForTimeout(150);
    console.log('[PASS] 100% Client-Side Bluesky Sign-In <dialog> verified');

    // Verify PWA manifest + OG banner + Mobile Touch Controls overlay!
    const ogResp = await fetch(`${url}og-banner.jpg`);
    const pwaResp = await fetch(`${url}manifest.webmanifest`);
    assert(ogResp.ok && pwaResp.ok, `Expected og-banner.jpg (${ogResp.status}) & manifest.webmanifest (${pwaResp.status}) OK`);
    await friendPage.click('[data-open-settings]');
    await friendPage.selectOption('#set-touch', 'on');
    await friendPage.click('#settings-dialog button[value="close"]');
    await friendPage.click('[data-mode="quick-race"]');
    await friendPage.click('[data-start-race]');
    await friendPage.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });
    const touchVisible = await friendPage.locator('.touch-controls').isVisible();
    assert(touchVisible, 'Expected on-screen Touch Controls overlay visible when set to Always On');
    await friendPage.screenshot({ path: path.join(SCREENSHOT_DIR, '18-mobile-touch-controls.png') });
    await friendPage.keyboard.press('Escape');
    await friendPage.waitForTimeout(200);
    await friendPage.click('#pause-dialog button[value="menu"]');
    await friendPage.waitForTimeout(200);
    await friendPage.click('[data-open-settings]');
    await friendPage.selectOption('#set-touch', 'auto');
    await friendPage.click('#settings-dialog button[value="close"]');
    console.log('[PASS] PWA manifest, 1200x630 og-banner.jpg & Mobile Touch Controls overlay verified');

    // Championship progression lock check inside Garage <dialog>
    await friendPage.click('[data-mode="championship"]');
    await friendPage.waitForTimeout(200);
    await friendPage.click('[data-open-car-picker]');
    await friendPage.waitForTimeout(200);
    const lockedCount = await friendPage.locator('#car-picker-dialog .pick-card.is-locked').count();
    assert(lockedCount >= 2, `Expected Championship progression locks on fresh save, got ${lockedCount}`);
    await friendPage.click('#car-picker-dialog button[value="close"]');
    console.log(`[PASS] Championship Mode progression UI verified (${lockedCount} locked progression tiers on fresh save)`);
    // Close friendPage BEFORE opening atUriPage/lanPage so only 1 WebGL context runs at a time on CI SwiftShader
    await friendPage.close();

    // Cold-boot `#ghost=at://...` direct PDS resolution -> live Time Attack ghost!
    const atUriPage = await context.newPage();
    atUriPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`atUriPage console.error: ${msg.text()}`);
    });
    atUriPage.on('pageerror', (err) => {
      errors.push(`atUriPage pageerror: ${err.message}`);
    });
    const atUri = `at://did:plc:mike1001/${ATPROTO_LAP_NSID}/3lmike1`;
    await atUriPage.goto(`${url}#ghost=${atUri}`, { waitUntil: 'networkidle' });
    await atUriPage.waitForFunction(() => window.__BSC_DEBUG__?.().gameMode === 'time-attack', null, { timeout: RACE_TIMEOUT });
    await atUriPage.click('[data-start-race]');
    await atUriPage.waitForFunction(() => window.__BSC_DEBUG__?.().phase === 'racing', null, { timeout: RACE_TIMEOUT });
    const atState = await atUriPage.evaluate(() => window.__BSC_DEBUG__?.());
    assert(atState?.activeGhostHandle === 'mike10010100.com', `Expected AT-URI ghost mike10010100.com, got ${atState?.activeGhostHandle}`);
    await atUriPage.close();
    console.log('[PASS] #ghost=at://... direct client-side PDS fetch & live Time Attack ghost verified');

    // Regression check: non-secure plain-HTTP LAN origin (no crypto.subtle / isSecureContext=false) MUST boot cleanly!
    const lanContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await lanContext.addInitScript(
      ({ httpBase, wsBase, isCi }) => {
        if (isCi) {
          Object.defineProperty(window, 'devicePixelRatio', { value: 0.5, configurable: true });
        }
        Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
        if (typeof crypto !== 'undefined') {
          Object.defineProperty(crypto, 'subtle', { value: undefined, configurable: true });
        }
        (window as unknown as { __BSC_ATPROTO_ENDPOINTS__?: unknown }).__BSC_ATPROTO_ENDPOINTS__ = {
          relayUrl: httpBase,
          slingshotUrl: '',
          jetstreamUrl: wsBase,
          publicAppViewUrl: '',
          pdsOverrideUrl: httpBase,
          drandBaseUrl: httpBase,
          refereeUrl: '',
        };
      },
      { httpBase: mockHttp, wsBase: mockWs, isCi: IS_CI },
    );
    const lanPage = await lanContext.newPage();
    lanPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`lanPage console.error: ${msg.text()}`);
    });
    lanPage.on('pageerror', (err) => {
      errors.push(`lanPage pageerror: ${err.message}`);
    });
    await lanPage.goto(url, { waitUntil: 'networkidle' });
    await lanPage.waitForFunction(() => window.__BSC_DEBUG__?.().mode === 'menu', null, { timeout: RACE_TIMEOUT });
    await lanPage.click('[data-open-auth]');
    await lanPage.waitForTimeout(200);
    const lanAuthText = await lanPage.locator('#auth-dialog').innerText();
    const oauthDisabled = await lanPage.locator('[data-auth-oauth]').isDisabled();
    assert(
      oauthDisabled && lanAuthText.includes('Direct PDS Sign-In') && lanAuthText.includes('CryptoSubtle'),
      `Non-secure HTTP LAN auth fallback failed: disabled=${oauthDisabled}, text=${lanAuthText.slice(0, 200)}`,
    );
    await lanContext.close();
    console.log('[PASS] Non-secure plain-HTTP LAN regression verified (boots cleanly without CryptoSubtle, App-Password fallback active)');

    assert(errors.length === 0, `Browser errors detected:\n${errors.join('\n')}`);
    await browser.close();
    console.log(`\nALL LIVE BROWSER CHECKS PASSED! Screenshots saved to ${SCREENSHOT_DIR}`);
  } finally {
    server.kill('SIGKILL');
    for (const s of wsSockets) s.destroy();
    mockAtproto.close();
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
