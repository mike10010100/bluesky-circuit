import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const LOCAL_CHROME = '/home/mike10010100/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome';
const CHROME_PATH = process.env.CHROME_PATH || (fs.existsSync(LOCAL_CHROME) ? LOCAL_CHROME : undefined);
const PORT = 4186;
const BASE_URL = `http://127.0.0.1:${PORT}/`;
const LOCAL_OUT_DIR =
  '/home/mike10010100/.gemini/antigravity-cli/brain/98e066fe-a9a8-43b3-a713-45fd74410270/scratch';
const OUT_DIR =
  process.env.MOBILE_SHOTS_DIR ||
  (fs.existsSync(LOCAL_OUT_DIR) ? LOCAL_OUT_DIR : path.join(os.tmpdir(), 'bsc-mobile-shots'));

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  w: number;
  h: number;
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`MOBILE AUDIT FAILED: ${msg}`);
}

function intersects(a: Rect, b: Rect): boolean {
  return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
}

async function waitForServer(url: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server at ${url} did not become ready`);
}

async function run(): Promise<void> {
  console.log('=== BLUE SKY CIRCUIT · EXHAUSTIVE MOBILE AUDIT ===\n');
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const srv = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    stdio: 'ignore',
  });

  try {
    await waitForServer(BASE_URL);
    const browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: [
        '--enable-gpu',
        '--use-gl=angle',
        '--use-angle=vulkan',
        '--enable-features=Vulkan',
        '--ignore-gpu-blocklist',
      ],
    });

    const viewports = [
      { name: 'se-320x568', width: 320, height: 568, isLandscape: false, fullAudit: false },
      { name: 'android-inapp-360x640', width: 360, height: 640, isLandscape: false, fullAudit: true },
      { name: 'iphone-inapp-390x720', width: 390, height: 720, isLandscape: false, fullAudit: false },
      { name: 'landscape-inapp-800x310', width: 800, height: 310, isLandscape: true, fullAudit: true },
      { name: 'landscape-full-844x390', width: 844, height: 390, isLandscape: true, fullAudit: false },
    ];

    const failures: string[] = [];
    const check = (cond: boolean, msg: string) => {
      if (!cond) {
        console.error(`  [FAIL] ${msg}`);
        failures.push(msg);
      }
    };

    for (const vp of viewports) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: true,
        isMobile: true,
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(12000);
      const errs: string[] = [];
      page.on('pageerror', (e) => errs.push(e.message));
      page.on('console', (m) => {
        if (m.type() === 'error') errs.push(m.text());
      });

      await page.goto(BASE_URL, { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-start-race]');
      await page.waitForTimeout(200);

      // Verify pointer: coarse is active so real mobile CSS rules are exercised!
      const isCoarse = await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches);
      check(isCoarse, `${vp.name}: expected (pointer: coarse) media query to match`);

      // 1. Lobby above-the-fold + zero right clipping check
      const lobbyGeom = await page.evaluate(() => {
        const s = document.querySelector('[data-start-race]')?.getBoundingClientRect();
        const g = document.querySelector('[data-open-settings]')?.getBoundingClientRect();
        return {
          startBtn: s ? { left: Math.round(s.left), right: Math.round(s.right), top: Math.round(s.top), bottom: Math.round(s.bottom), w: Math.round(s.width), h: Math.round(s.height) } : null,
          settingsBtn: g ? { left: Math.round(g.left), right: Math.round(g.right), top: Math.round(g.top), bottom: Math.round(g.bottom), w: Math.round(g.width), h: Math.round(g.height) } : null,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      check(
        lobbyGeom.startBtn !== null && lobbyGeom.startBtn.bottom <= vp.height + 2,
        `${vp.name} Lobby START RACE clipped below fold: bottom=${lobbyGeom.startBtn?.bottom}/${vp.height}`,
      );
      check(
        lobbyGeom.settingsBtn !== null && lobbyGeom.settingsBtn.right <= vp.width + 2,
        `${vp.name} Lobby SETTINGS clipped right: right=${lobbyGeom.settingsBtn?.right}/${vp.width}`,
      );
      check(lobbyGeom.overflowX <= 2, `${vp.name} Lobby horizontal overflow: ${lobbyGeom.overflowX}px`);

      if (vp.fullAudit) {
        await page.screenshot({ path: path.join(OUT_DIR, `mobile-audit-${vp.width}x${vp.height}-lobby.png`) });

        // Check all 5 mode tabs render cleanly without horizontal overflow
        for (const mode of ['championship', 'time-attack', 'split-screen', 'online-p2p', 'quick-race']) {
          await page.locator(`[data-mode="${mode}"]`).click();
          await page.waitForTimeout(80);
          const ox = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          check(ox <= 2, `${vp.name} mode=${mode} horizontal overflow ${ox}px`);
        }

        // Check Track Picker dialog
        await page.locator('[data-open-track-picker]').click();
        await page.waitForSelector('#track-picker-dialog[open]');
        const trackDlgOk = await page.evaluate(() => {
          const dlg = document.getElementById('track-picker-dialog')!;
          const dr = dlg.getBoundingClientRect();
          const closeBtn = dlg.querySelector('button[value="close"], .picker-header button') as HTMLElement | null;
          const cr = closeBtn?.getBoundingClientRect();
          return {
            inVp: dr.left >= 0 && dr.right <= window.innerWidth + 2 && dr.bottom <= window.innerHeight + 2,
            closeHit: cr ? cr.right <= window.innerWidth && cr.bottom <= window.innerHeight : false,
          };
        });
        check(trackDlgOk.inVp && trackDlgOk.closeHit, `${vp.name} Track Picker dialog out of bounds`);
        await page.keyboard.press('Escape');

        // Check Garage dialog + 12/12 3D thumbnails
        await page.locator('[data-open-car-picker]').click();
        await page.waitForSelector('#car-picker-dialog[open]');
        await page.waitForFunction(
          () => document.querySelectorAll('#car-picker-body img.car-thumb.is-ready').length === 12,
        );
        await page.waitForTimeout(160);
        if (vp.isLandscape) {
          await page.screenshot({ path: path.join(OUT_DIR, `mobile-audit-${vp.width}x${vp.height}-garage.png`) });
        }
        await page.keyboard.press('Escape');

        // Check Leaderboard, Settings & Auth dialogs
        for (const [btnSel, dlgId] of [
          ['[data-open-ghost]', 'ghost-dialog'],
          ['[data-open-settings]', 'settings-dialog'],
          ['[data-open-auth]', 'auth-dialog'],
        ] as const) {
          await page.locator(btnSel).click();
          await page.waitForSelector(`#${dlgId}[open]`);
          const ok = await page.evaluate((id) => {
            const r = document.getElementById(id)!.getBoundingClientRect();
            return r.left >= 0 && r.right <= window.innerWidth + 2 && r.bottom <= window.innerHeight + 2;
          }, dlgId);
          check(ok, `${vp.name} #${dlgId} out of viewport bounds`);
          await page.keyboard.press('Escape');
        }
      }

      // 2. Start Race -> verify zero HUD/touch overlaps AND clear center car safe-zone!
      await page.locator('[data-start-race]').click();
      await page.waitForSelector('.touch-controls:not(.hidden)');
      await page.waitForTimeout(350);

      if (vp.fullAudit) {
        await page.screenshot({ path: path.join(OUT_DIR, `mobile-audit-${vp.width}x${vp.height}-race.png`) });
      }

      const raceGeom = await page.evaluate(() => {
        const out: Record<string, { left: number; right: number; top: number; bottom: number; w: number; h: number }> = {};
        for (const [k, sel] of [
          ['topLeft', '.hud-top-left'],
          ['topRight', '.hud-top-right'],
          ['minimap', '.hud-minimap'],
          ['steer', '.touch-steer-pad'],
          ['rightZone', '.touch-right-zone'],
          ['autoGas', '.touch-mini-toggle'],
          ['brk', '.touch-brake'],
          ['drift', '.touch-drift'],
          ['gas', '.touch-gas'],
          ['speedo', '.hud-bottom-right'],
        ]) {
          const r = document.querySelector(sel)!.getBoundingClientRect();
          out[k] = {
            left: Math.round(r.left),
            right: Math.round(r.right),
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
            w: Math.round(r.width),
            h: Math.round(r.height),
          };
        }
        return out as {
          topLeft: Rect;
          topRight: Rect;
          minimap: Rect;
          steer: Rect;
          rightZone: Rect;
          autoGas: Rect;
          brk: Rect;
          drift: Rect;
          gas: Rect;
          speedo: Rect;
        };
      });

      const pairs: Array<[string, Rect, string, Rect]> = [
        ['topLeft', raceGeom.topLeft, 'topRight', raceGeom.topRight],
        ['topLeft', raceGeom.topLeft, 'speedo', raceGeom.speedo],
        ['topRight', raceGeom.topRight, 'rightZone', raceGeom.rightZone],
        ['minimap', raceGeom.minimap, 'rightZone', raceGeom.rightZone],
        ['steer', raceGeom.steer, 'rightZone', raceGeom.rightZone],
        ['speedo', raceGeom.speedo, 'steer', raceGeom.steer],
        ['speedo', raceGeom.speedo, 'rightZone', raceGeom.rightZone],
      ];
      for (const [n1, r1, n2, r2] of pairs) {
        check(
          !intersects(r1, r2),
          `${vp.name} OVERLAP: ${n1}(${JSON.stringify(r1)}) overlaps ${n2}(${JSON.stringify(r2)})`,
        );
      }

      // Center Car Safe-Zone invariant: player car sits centered in lower-mid screen
      // (directly prevents speedometer or touch controls from ever covering the car on portrait OR landscape!)
      const carSafeZone: Rect = vp.isLandscape
        ? {
            left: Math.round(vp.width * 0.34),
            right: Math.round(vp.width * 0.66),
            top: Math.round(vp.height * 0.48),
            bottom: Math.round(vp.height * 0.96),
            w: Math.round(vp.width * 0.32),
            h: Math.round(vp.height * 0.48),
          }
        : {
            left: Math.round(vp.width * 0.36),
            right: Math.round(vp.width * 0.64),
            top: Math.round(vp.height * 0.50),
            bottom: Math.round(vp.height * 0.72),
            w: Math.round(vp.width * 0.28),
            h: Math.round(vp.height * 0.22),
          };

      for (const [name, rect] of [
        ['topLeft', raceGeom.topLeft],
        ['topRight', raceGeom.topRight],
        ['steer', raceGeom.steer],
        ['autoGas', raceGeom.autoGas],
        ['brk', raceGeom.brk],
        ['drift', raceGeom.drift],
        ['gas', raceGeom.gas],
        ['speedo', raceGeom.speedo],
      ] as Array<[string, Rect]>) {
        check(
          !intersects(rect, carSafeZone),
          `${vp.name} CAR OBSCURED: ${name}(${JSON.stringify(rect)}) invades center car safe zone ${JSON.stringify(carSafeZone)}`,
        );
      }

      // 3. Interactive touch controls + Pause + Finish overlay checks on fullAudit viewports
      if (vp.fullAudit) {
        // Test steering pointer drag + auto-gas toggle
        const steerBox = raceGeom.steer;
        const steerY = steerBox.top + steerBox.h / 2;
        await page.mouse.move(steerBox.left + steerBox.w * 0.5, steerY);
        await page.mouse.down();
        await page.mouse.move(steerBox.left + steerBox.w * 0.85, steerY);
        const steerValRight = await page.locator('[data-touch-steer]').getAttribute('aria-valuenow');
        await page.mouse.up();
        check(Number(steerValRight) > 30, `${vp.name} steer right drag failed (got ${steerValRight})`);

        await page.locator('[data-touch-autogas]').click();
        const autoGasPressed = await page.locator('[data-touch-autogas]').getAttribute('aria-pressed');
        check(autoGasPressed === 'true', `${vp.name} AUTO-GAS toggle failed`);

        // Test Pause dialog hides touch controls & buttons are hit-testable
        await page.getByRole('button', { name: /^PAUSE$/i }).click();
        await page.waitForSelector('#pause-dialog[open]');
        const pauseOk = await page.evaluate(() => {
          const tc = document.querySelector('.touch-controls')!;
          const tcHidden = tc.classList.contains('hidden');
          const resumeBtn = document.querySelector('#pause-dialog button[value="resume"]') as HTMLElement;
          const r = resumeBtn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { tcHidden, resumeHit: hit === resumeBtn || resumeBtn.contains(hit), inVp: r.bottom <= window.innerHeight };
        });
        check(pauseOk.tcHidden && pauseOk.resumeHit && pauseOk.inVp, `${vp.name} Pause check failed: ${JSON.stringify(pauseOk)}`);
        await page.locator('#pause-dialog button[value="resume"]').click();
        await page.waitForSelector('.touch-controls:not(.hidden)');

        // Test Finish overlay hides touch controls & all 3 finish buttons are hit-testable
        await page.evaluate(() => {
          const ov = document.querySelector('.hud-finish-overlay');
          if (ov) {
            ov.classList.remove('hidden');
            ov.innerHTML = `<div class="finish-card"><div class="finish-kicker">CHECKERED FLAG</div><h2 class="finish-place">1<span>ST</span> PLACE</h2><div class="finish-stats"><div><span>TOTAL</span><strong>01:08.40</strong></div><div><span>BEST</span><strong>00:22.10</strong></div></div><div class="finish-actions"><button type="button" class="btn" data-finish-share>SHARE GHOST</button><button type="button" class="btn btn-primary" data-finish-retry>RACE AGAIN</button><button type="button" class="btn" data-finish-menu>MAIN MENU</button></div></div>`;
          }
        });
        const finishOk = await page.evaluate(() => {
          const tcDisplay = getComputedStyle(document.querySelector('.touch-controls')!).display;
          const btns = ['[data-finish-share]', '[data-finish-retry]', '[data-finish-menu]'].map((sel) => {
            const el = document.querySelector(sel) as HTMLElement;
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { sel, hitSelf: hit === el || el.contains(hit), inVp: r.bottom <= window.innerHeight && r.top >= 0 };
          });
          return { tcDisplay, btns };
        });
        check(
          finishOk.tcDisplay === 'none' && finishOk.btns.every((b) => b.hitSelf && b.inVp),
          `${vp.name} Finish overlay check failed: ${JSON.stringify(finishOk)}`,
        );
      }

      check(errs.length === 0, `${vp.name} runtime errors: ${errs.join('; ')}`);
      const steerGap = raceGeom.rightZone.left - raceGeom.steer.right;
      const rightVertGap = raceGeom.rightZone.top - raceGeom.minimap.bottom;
      console.log(
        `[VP]   ${vp.name} (${vp.width}x${vp.height}): steerGap=${steerGap}px | minimapToControlsGap=${rightVertGap}px | errs=${errs.length}`,
      );
      await ctx.close();
    }

    await browser.close();
    assert(failures.length === 0, `${failures.length} mobile audit failure(s) found`);
    console.log('\nALL EXHAUSTIVE MOBILE CHECKS PASSED!');
  } finally {
    srv.kill();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
