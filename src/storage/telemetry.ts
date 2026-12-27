/**
 * Zero-cost, privacy-safe client error telemetry for Blue Sky Circuit.
 *
 * Sends ONLY crash/error diagnostics (zero handles, zero DIDs, zero tokens, zero URL hashes/PII)
 * to our stateless Cloudflare Worker (`POST /v1/telemetry/error`), where Cloudflare Workers
 * Observability automatically indexes & groups runtime issues for free.
 *
 * Strictly disabled on loopback (`127.0.0.1` / `localhost`), when `refereeUrl` is blank,
 * and rate-limited + deduplicated to max 6 unique beacons per browser session.
 */

import { stripTrailingSlashes } from '../sim/codecUtils';
import { SIM_VERSION } from '../sim/types';
import { isValidRefereeUrl } from './refereeClient';

export const APP_VERSION = '1.0.0';

export type TelemetryErrorKind =
  | 'pageerror'
  | 'unhandledrejection'
  | 'webgl_context_lost'
  | 'pds_error'
  | 'p2p_error'
  | 'referee_error'
  | 'worker_error';

export interface TelemetryContextSnapshot {
  mode?: string;
  gameMode?: string;
  trackId?: string;
  carId?: string;
}

const MAX_BEACONS_PER_SESSION = 6;

function detectUaFamily(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  const mobile = /Mobi|Android|iPhone|iPad/i.test(ua) ? 'mobile' : 'desktop';
  const os = /iPhone|iPad|iOS/i.test(ua)
    ? 'ios'
    : /Android/i.test(ua)
      ? 'android'
      : /Mac OS X/i.test(ua)
        ? 'macos'
        : /Windows/i.test(ua)
          ? 'windows'
          : /Linux/i.test(ua)
            ? 'linux'
            : 'other';
  const browser = /Firefox\//i.test(ua)
    ? 'firefox'
    : /Edg\//i.test(ua)
      ? 'edge'
      : /Chrome\/|CriOS\//i.test(ua)
        ? 'chrome'
        : /Safari\//i.test(ua)
          ? 'safari'
          : 'other';
  return `${mobile}/${os}/${browser}`;
}

function scrubSensitiveText(input: string, maxLen: number): string {
  return (
    (input || '')
      // Strip any AT-URIs, DIDs, JWTs, OAuth codes, or share hashes before sending
      .replace(/did:[a-z0-9]+:[A-Za-z0-9._-]+/gi, 'did:<redacted>')
      .replace(/eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9._-]+/g, '<jwt>')
      .replace(/([?&#](?:code|state|iss|ghost|race)=)[^&#\s]+/gi, '$1<redacted>')
      .replace(/BSC[12RSAC][0-9]*:[A-Za-z0-9_-]{8,}/g, '<bsc-code>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen)
  );
}

/**
 * Detect benign iOS/WebKit background-tab IndexedDB closure rejections
 * (e.g. `@atproto/oauth-client-browser` periodic cleanup firing while Safari suspends a tab).
 */
export function isBenignBackgroundIdbError(reason: unknown): boolean {
  let msg = '';
  if (reason instanceof Error) {
    msg = reason.message;
  } else if (typeof reason === 'string') {
    msg = reason;
  } else if (reason && typeof reason === 'object' && 'message' in reason) {
    const rawMsg = (reason as { message?: unknown }).message;
    if (typeof rawMsg === 'string') msg = rawMsg;
  }
  if (!/database (?:closed|connection is closing)/i.test(msg)) {
    return false;
  }
  let name = '';
  if (reason && typeof reason === 'object' && 'name' in reason) {
    const rawName = (reason as { name?: unknown }).name;
    if (typeof rawName === 'string') name = rawName;
  }
  const stack = reason instanceof Error ? (reason.stack ?? '') : '';
  return (
    name === 'InvalidStateError' ||
    !stack ||
    /cleanup|transaction|atproto|indexeddb|idb/i.test(stack)
  );
}

export class ClientErrorTelemetry {
  private endpointBase = '';
  private contextFn: () => TelemetryContextSnapshot;
  private sentCount = 0;
  private seenKeys = new Set<string>();
  private installed = false;

  constructor(endpointBase: string, contextFn: () => TelemetryContextSnapshot) {
    this.setEndpoint(endpointBase);
    this.contextFn = contextFn;
  }

  setEndpoint(base: string): void {
    const clean = stripTrailingSlashes((base || '').trim());
    this.endpointBase = isValidRefereeUrl(clean) ? clean : '';
  }

  private isAllowedOrigin(): boolean {
    if (!this.endpointBase || typeof window === 'undefined') return false;
    const host = window.location.hostname;
    // Never spam production logs during local dev / automated Playwright loopback runs
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return false;
    return true;
  }

  installGlobalListeners(canvas?: HTMLCanvasElement | null): void {
    if (this.installed || typeof window === 'undefined') return;
    this.installed = true;

    window.addEventListener('error', (ev) => {
      const msg = ev.message || (ev.error instanceof Error ? ev.error.message : 'Uncaught error');
      const stack =
        ev.error instanceof Error ? ev.error.stack : `${ev.filename || ''}:${ev.lineno || 0}`;
      this.report('pageerror', msg, stack);
    });

    window.addEventListener('unhandledrejection', (ev) => {
      if (isBenignBackgroundIdbError(ev.reason)) {
        ev.preventDefault();
        return;
      }
      const reason = ev.reason;
      const msg =
        reason instanceof Error
          ? reason.message
          : typeof reason === 'string'
            ? reason
            : 'Unhandled promise rejection';
      const stack = reason instanceof Error ? reason.stack : undefined;
      this.report('unhandledrejection', msg, stack);
    });

    if (canvas) {
      canvas.addEventListener('webglcontextlost', () => {
        this.report('webgl_context_lost', 'WebGL rendering context lost');
      });
    }
  }

  report(kind: TelemetryErrorKind, message: string, stack?: string): void {
    if (!this.isAllowedOrigin()) return;
    if (this.sentCount >= MAX_BEACONS_PER_SESSION) return;

    const cleanMsg = scrubSensitiveText(message, 240);
    if (!cleanMsg) return;
    const dedupKey = `${kind}|${cleanMsg.slice(0, 80)}`;
    if (this.seenKeys.has(dedupKey)) return;
    this.seenKeys.add(dedupKey);
    this.sentCount++;

    const ctx = this.contextFn();
    const payload = {
      appVersion: APP_VERSION,
      simVersion: SIM_VERSION,
      kind,
      message: cleanMsg,
      stack: stack ? scrubSensitiveText(stack, 700) : undefined,
      mode: ctx.mode?.slice(0, 24),
      gameMode: ctx.gameMode?.slice(0, 24),
      trackId: ctx.trackId?.slice(0, 48),
      carId: ctx.carId?.slice(0, 48),
      uaFamily: detectUaFamily(),
      viewport:
        typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : undefined,
    };

    const url = `${this.endpointBase}/v1/telemetry/error`;
    const body = JSON.stringify(payload);
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([body], { type: 'text/plain;charset=UTF-8' });
        if (navigator.sendBeacon(url, blob)) return;
      }
      void fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Telemetry must never throw
    }
  }
}
