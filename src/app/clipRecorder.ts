export interface CapturedHighlightClip {
  blob: Blob;
  mimeType: string;
  extension: 'webm' | 'mp4';
  durationMs: number;
  createdAtMs: number;
  filename: string;
  trackName: string;
}

export interface ClipRecorderUiState {
  supported: boolean;
  recording: boolean;
  rolling: boolean;
  remainingSec: number;
  hasReadyClip: boolean;
}

const DEFAULT_CLIP_DURATION_MS = 6000;
const MIN_ROLLING_SEGMENT_MS = 2000;
const PREFERRED_CLIP_MIMES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4',
] as const;

export function pickSupportedClipMimeType(
  isTypeSupported?: (mime: string) => boolean,
): { mimeType: string; extension: 'webm' | 'mp4' } | null {
  const check =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : null);
  if (!check) {
    return typeof MediaRecorder !== 'undefined'
      ? { mimeType: 'video/webm', extension: 'webm' }
      : null;
  }
  for (const mime of PREFERRED_CLIP_MIMES) {
    if (check(mime)) {
      return { mimeType: mime, extension: mime.startsWith('video/mp4') ? 'mp4' : 'webm' };
    }
  }
  return { mimeType: 'video/webm', extension: 'webm' };
}

export function isClipRecordingSupported(canvas?: HTMLCanvasElement | null): boolean {
  if (typeof MediaRecorder === 'undefined') return false;
  if (canvas && typeof canvas.captureStream !== 'function') return false;
  return true;
}

export function formatClipFilename(trackName: string, extension: 'webm' | 'mp4' = 'webm'): string {
  const slug = trackName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `bluesky-circuit-${slug || 'highlight'}-6s.${extension}`;
}

export function triggerClipDownload(clip: CapturedHighlightClip): void {
  const url = URL.createObjectURL(clip.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = clip.filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * Lazy-loaded WebM/MP4 6-Second Instant Replay Highlight Clip Recorder.
 *
 * Uses clean standalone MediaRecorder segments so every captured clip always begins with a valid
 * EBML/moov header and keyframe (zero corrupted rolling buffers).
 */
export class InstantClipRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private activeChunks: Blob[] = [];
  private activeAborted = false;
  private segmentStartMs = 0;
  private segmentTimer: number | null = null;
  private tickTimer: number | null = null;
  private rolling = false;
  private oneShotActive = false;
  private oneShotRemainingSec = 0;
  private trackName = 'Circuit';
  private mimeType = 'video/webm';
  private extension: 'webm' | 'mp4' = 'webm';
  private latestClip: CapturedHighlightClip | null = null;
  private pendingResolve: ((clip: CapturedHighlightClip | null) => void) | null = null;
  private onStateChange?: () => void;

  constructor(onStateChange?: () => void) {
    this.onStateChange = onStateChange;
  }

  getUiState(): ClipRecorderUiState {
    return {
      supported: isClipRecordingSupported(),
      recording: this.oneShotActive,
      rolling: this.rolling,
      remainingSec: this.oneShotRemainingSec,
      hasReadyClip: this.latestClip !== null,
    };
  }

  getLatestClip(): CapturedHighlightClip | null {
    return this.latestClip;
  }

  clearLatestClip(): void {
    this.latestClip = null;
    this.onStateChange?.();
  }

  private ensureStream(canvas: HTMLCanvasElement, fps = 24): MediaStream | null {
    if (!isClipRecordingSupported(canvas)) return null;
    if (this.stream && this.stream.active) return this.stream;
    try {
      this.stream = canvas.captureStream(fps);
      return this.stream;
    } catch {
      return null;
    }
  }

  private clearTimers(): void {
    if (this.segmentTimer !== null) {
      window.clearTimeout(this.segmentTimer);
      this.segmentTimer = null;
    }
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private startSegment(
    canvas: HTMLCanvasElement,
    durationMs: number,
    onDone: (clip: CapturedHighlightClip | null) => void,
  ): boolean {
    const stream = this.ensureStream(canvas, 24);
    const chosen = pickSupportedClipMimeType();
    if (!stream || !chosen) {
      onDone(null);
      return false;
    }
    this.mimeType = chosen.mimeType;
    this.extension = chosen.extension;
    this.activeChunks = [];
    this.segmentStartMs = performance.now();

    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, {
        mimeType: chosen.mimeType,
        videoBitsPerSecond: 2_200_000,
      });
    } catch {
      try {
        rec = new MediaRecorder(stream);
      } catch {
        onDone(null);
        return false;
      }
    }

    this.recorder = rec;
    this.activeAborted = false;
    rec.addEventListener('dataavailable', (ev: BlobEvent) => {
      if (!this.activeAborted && ev.data && ev.data.size > 0) this.activeChunks.push(ev.data);
    });
    rec.addEventListener('stop', () => {
      if (this.activeAborted) return;
      const elapsed = Math.max(250, Math.round(performance.now() - this.segmentStartMs));
      const blob =
        this.activeChunks.length > 0 ? new Blob(this.activeChunks, { type: this.mimeType }) : null;
      this.activeChunks = [];
      if (this.recorder === rec) this.recorder = null;
      const clip: CapturedHighlightClip | null =
        blob && blob.size > 0
          ? {
              blob,
              mimeType: this.mimeType,
              extension: this.extension,
              durationMs: elapsed,
              createdAtMs: Date.now(),
              filename: formatClipFilename(this.trackName, this.extension),
              trackName: this.trackName,
            }
          : null;
      if (clip) this.latestClip = clip;
      onDone(clip);
    });
    rec.addEventListener('error', () => {
      if (this.activeAborted) return;
      if (this.recorder === rec) this.recorder = null;
      onDone(null);
    });

    try {
      rec.start(500);
    } catch {
      this.recorder = null;
      onDone(null);
      return false;
    }

    this.segmentTimer = window.setTimeout(() => {
      this.segmentTimer = null;
      if (this.recorder === rec && rec.state === 'recording') {
        try {
          rec.stop();
        } catch {
          onDone(null);
        }
      }
    }, durationMs);
    return true;
  }

  startRollingBuffer(canvas: HTMLCanvasElement, trackName: string): boolean {
    this.stopAll();
    this.trackName = trackName;
    if (!isClipRecordingSupported(canvas)) return false;
    this.rolling = true;
    const cycle = () => {
      if (!this.rolling) return;
      this.startSegment(canvas, DEFAULT_CLIP_DURATION_MS, (clip) => {
        if (this.pendingResolve) {
          const resolve = this.pendingResolve;
          this.pendingResolve = null;
          resolve(clip ?? this.latestClip);
        }
        this.onStateChange?.();
        if (this.rolling) cycle();
      });
    };
    cycle();
    this.onStateChange?.();
    return true;
  }

  /**
   * Immediately capture the last 6s highlight if rolling buffer is armed,
   * or record a clean on-demand 6-second highlight clip directly from the live canvas.
   */
  captureHighlight(
    canvas: HTMLCanvasElement,
    trackName: string,
    durationMs = DEFAULT_CLIP_DURATION_MS,
  ): Promise<CapturedHighlightClip | null> {
    this.trackName = trackName;
    if (this.rolling) {
      const elapsed = performance.now() - this.segmentStartMs;
      if (
        this.recorder &&
        this.recorder.state === 'recording' &&
        elapsed >= MIN_ROLLING_SEGMENT_MS
      ) {
        this.clearTimers();
        return new Promise((resolve) => {
          this.pendingResolve = resolve;
          try {
            this.recorder?.stop();
          } catch {
            this.pendingResolve = null;
            resolve(this.latestClip);
          }
        });
      }
      if (this.latestClip) return Promise.resolve(this.latestClip);
    }

    if (this.oneShotActive) return Promise.resolve(null);
    this.stopAll();
    this.trackName = trackName;
    this.oneShotActive = true;
    this.oneShotRemainingSec = durationMs / 1000;
    const endAt = performance.now() + durationMs;
    this.tickTimer = window.setInterval(() => {
      this.oneShotRemainingSec = Math.max(0, (endAt - performance.now()) / 1000);
      this.onStateChange?.();
    }, 150);
    this.onStateChange?.();

    return new Promise((resolve) => {
      const ok = this.startSegment(canvas, durationMs, (clip) => {
        this.clearTimers();
        this.oneShotActive = false;
        this.oneShotRemainingSec = 0;
        this.onStateChange?.();
        resolve(clip);
      });
      if (!ok) {
        this.clearTimers();
        this.oneShotActive = false;
        this.oneShotRemainingSec = 0;
        this.onStateChange?.();
      }
    });
  }

  /**
   * Snapshot the current rolling segment cleanly on checkered flag so the Finish Card has a clip ready.
   */
  finalizeRollingAtFinish(): void {
    if (!this.rolling) return;
    this.rolling = false;
    this.clearTimers();
    if (this.recorder && this.recorder.state === 'recording') {
      try {
        this.recorder.stop();
      } catch {
        // Ignore stop errors on already-ended tracks
      }
    }
    this.onStateChange?.();
  }

  stopAll(): void {
    this.rolling = false;
    this.oneShotActive = false;
    this.oneShotRemainingSec = 0;
    this.clearTimers();
    if (this.pendingResolve) {
      const r = this.pendingResolve;
      this.pendingResolve = null;
      r(this.latestClip);
    }
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.activeAborted = true;
        this.recorder.stop();
      } catch {
        // Ignore shutdown errors
      }
    }
    this.recorder = null;
    this.activeChunks = [];
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.onStateChange?.();
  }
}

function escapeClipHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Open a native modal `<dialog>` previewing the captured 6s highlight video with Download & Share.
 */
export function showClipPreviewModal(clip: CapturedHighlightClip, onClose?: () => void): void {
  const existing = document.getElementById('clip-preview-dialog') as HTMLDialogElement | null;
  if (existing) existing.remove();

  const url = URL.createObjectURL(clip.blob);
  const sizeKb = Math.max(1, Math.round(clip.blob.size / 1024));
  const durSec = (clip.durationMs / 1000).toFixed(1);
  const shareFile =
    typeof File !== 'undefined'
      ? new File([clip.blob], clip.filename, { type: clip.mimeType })
      : null;
  const canWebShare = Boolean(
    shareFile &&
    typeof navigator !== 'undefined' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [shareFile] }),
  );

  const dlg = document.createElement('dialog');
  dlg.id = 'clip-preview-dialog';
  dlg.className = 'clip-dialog';
  dlg.setAttribute('aria-labelledby', 'clip-modal-title');
  dlg.innerHTML = `
    <div class="clip-modal-card">
      <div class="clip-dialog-head">
        <h1 id="clip-modal-title" class="clip-dialog-title">🎬 6S INSTANT HIGHLIGHT CLIP</h1>
        <form method="dialog">
          <button type="submit" class="btn btn-sm" value="close" aria-label="Close clip preview">✕</button>
        </form>
      </div>
      <div class="clip-video-wrap">
        <video class="clip-video-el" controls autoplay loop muted playsinline src="${url}"></video>
      </div>
      <div class="clip-meta-row">
        <span>${escapeClipHtml(clip.trackName)}</span>
        <span>${durSec}s · ${sizeKb} KB · ${clip.extension.toUpperCase()}</span>
      </div>
      <div class="clip-actions">
        ${canWebShare ? '<button type="button" class="btn btn-bsky" data-clip-share>📤 SHARE VIDEO</button>' : ''}
        <button type="button" class="btn btn-primary" data-clip-download autofocus>⬇ DOWNLOAD .${clip.extension.toUpperCase()}</button>
        <form method="dialog">
          <button type="submit" class="btn" value="close">CLOSE</button>
        </form>
      </div>
    </div>
  `;

  dlg.querySelector('[data-clip-download]')?.addEventListener('click', () => {
    triggerClipDownload(clip);
  });
  if (canWebShare && shareFile) {
    dlg.querySelector('[data-clip-share]')?.addEventListener('click', () => {
      void navigator
        .share({
          title: `Blue Sky Circuit — ${clip.trackName}`,
          text: `6-second arcade highlight from ${clip.trackName} on Blue Sky Circuit!`,
          files: [shareFile],
        })
        .catch(() => {});
    });
  }
  dlg.addEventListener('close', () => {
    dlg.returnValue = '';
    URL.revokeObjectURL(url);
    dlg.remove();
    onClose?.();
  });

  document.body.appendChild(dlg);
  dlg.showModal();
}

export async function runRaceHighlightClipFlow(params: {
  recorder: InstantClipRecorder;
  canvas: HTMLCanvasElement;
  trackName: string;
  canAutoPause: boolean;
  onToast: (text: string, kind: 'info' | 'ok' | 'err', durationMs: number) => void;
  onAutoPause: () => void;
  onAutoResume: () => void;
}): Promise<void> {
  const { recorder, canvas, trackName, canAutoPause, onToast, onAutoPause, onAutoResume } = params;
  if (!isClipRecordingSupported(canvas)) {
    onToast('Video clip capture is not supported in this browser.', 'err', 4000);
    return;
  }
  const ui = recorder.getUiState();
  if (!ui.rolling && !ui.recording) {
    onToast('RECORDING 6S HIGHLIGHT CLIP…', 'info', 6200);
  }
  const clip = await recorder.captureHighlight(canvas, trackName, 6000);
  if (!clip) {
    onToast('Could not finalize 6s clip — try again while racing.', 'err', 3500);
    return;
  }
  onToast('6S HIGHLIGHT CLIP READY!', 'ok', 3500);
  if (canAutoPause) onAutoPause();
  showClipPreviewModal(clip, () => {
    if (canAutoPause) onAutoResume();
  });
}
