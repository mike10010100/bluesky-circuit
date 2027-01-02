import { ALL_TRACKS } from '../content/tracks';
import type { AtprotoAuthManager } from '../storage/atprotoAuth';
import type { AtprotoLeaderboardProvider } from '../storage/atprotoLeaderboard';
import type { CommunityTrackHub } from '../storage/atprotoTracks';
import { CUSTOM_TRACK_CUP_ID, extractTrackTargetFromHash } from '../storage/customTracks';
import { extractGhostTargetFromHash } from '../storage/ghostCodec';
import { saveLocalDriverProfile } from '../storage/racerProfile';
import { formatLapTime } from '../ui/format';
import type { AppRuntimeState } from './appState';

export interface DeepLinkContext {
  state: AppRuntimeState;
  auth: AtprotoAuthManager;
  leaderboard: AtprotoLeaderboardProvider;
  trackHub: CommunityTrackHub;
  ghostDialog: HTMLDialogElement;
  setSelectedTrackAndCup: (trackId: string, cupId: string) => void;
  joinP2PInput: (raw: string) => Promise<{ ok: boolean; message: string }>;
  exitRaceQuietlyToMenu: () => void;
  refreshMenu: () => void;
  refreshGhostDialog: () => Promise<void>;
}

function readAndClearPendingRaceUri(): string | null {
  try {
    const stored = sessionStorage.getItem('bsc_pending_race_uri_v1');
    if (stored) sessionStorage.removeItem('bsc_pending_race_uri_v1');
    return stored;
  } catch {
    return null;
  }
}

function resolveGhostSourceLabel(
  kind: 'aturi' | 'proof' | 'code',
  replayVerified: boolean | undefined,
): string {
  if (kind === 'aturi') {
    return replayVerified ? 'SIM-VERIFIED ATPROTO GHOST' : 'ATPROTO PDS GHOST';
  }
  return kind === 'proof' ? 'SIM-VERIFIED BSC2 PROOF' : 'SHARED GHOST';
}

async function refreshRivalAlertsForCtx(ctx: DeepLinkContext): Promise<void> {
  if (!ctx.auth.isSignedIn()) {
    ctx.state.rivalAlerts = [];
    return;
  }
  const trackNames = new Map(ALL_TRACKS.map((t) => [t.id, t.name]));
  const next = await ctx.leaderboard
    .getRivalCrownAlerts(ctx.state.bestRecords, trackNames)
    .catch(() => []);
  if (
    next.length !== ctx.state.rivalAlerts.length ||
    next[0]?.gapMs !== ctx.state.rivalAlerts[0]?.gapMs
  ) {
    ctx.state.rivalAlerts = next;
    if (ctx.state.mode === 'menu') ctx.refreshMenu();
  }
}

function shouldScheduleLiveGhostRefresh(
  ev: { type: string; trackId?: string },
  ctx: DeepLinkContext,
): boolean {
  if (ev.type !== 'lap_upsert' && ev.type !== 'lap_delete') return false;
  if (!ctx.ghostDialog.open || ctx.state.leaderboardScope === 'local') return false;
  return !ev.trackId || ev.trackId === ctx.state.leaderboardTrackFilter;
}

export async function initAtprotoAndJetstream(ctx: DeepLinkContext): Promise<void> {
  const session = await ctx.auth.init().catch(() => null);

  if (session) {
    ctx.state.statusBanner = `SIGNED IN AS @${session.handle} · SOVEREIGN PDS READY`;
    const uri = ctx.state.pendingRaceAtUri ?? readAndClearPendingRaceUri();
    if (uri) {
      ctx.state.pendingRaceAtUri = null;
      void ctx.joinP2PInput(uri);
    }
    void refreshRivalAlertsForCtx(ctx);
    void import('../storage/racerProfileSync')
      .then(async ({ fetchDriverProfileByDid, mergeDriverProfiles }) => {
        const remote = await fetchDriverProfileByDid(session.did, {
          pdsOverrideUrl: session.pdsUrl,
        });
        if (!remote) return;
        ctx.state.racerProfile = mergeDriverProfiles(ctx.state.racerProfile, remote);
        saveLocalDriverProfile(ctx.state.racerProfile);
        if (ctx.state.mode === 'menu') ctx.refreshMenu();
      })
      .catch(() => {});
  }
  if (ctx.state.mode === 'menu') ctx.refreshMenu();

  // Connect 100% client-side directly to Bluesky Jetstream filtered strictly to our lap lexicon!
  let jetstreamRefreshTimer: number | null = null;
  const scheduleGhostRefresh = () => {
    if (jetstreamRefreshTimer !== null) return;
    jetstreamRefreshTimer = window.setTimeout(() => {
      jetstreamRefreshTimer = null;
      if (ctx.ghostDialog.open) void ctx.refreshGhostDialog();
    }, 500);
  };

  ctx.leaderboard.subscribeLive((ev) => {
    if (ev.type === 'connected' || ev.type === 'disconnected') {
      if (ctx.state.mode === 'menu') ctx.refreshMenu();
      if (ctx.ghostDialog.open) void ctx.refreshGhostDialog();
      return;
    }
    if (ev.type === 'lap_upsert') void refreshRivalAlertsForCtx(ctx);
    if (shouldScheduleLiveGhostRefresh(ev, ctx)) scheduleGhostRefresh();
  });
}

async function handleTrackUrlHash(ctx: DeepLinkContext, hash: string): Promise<void> {
  try {
    const importedTrack = await ctx.trackHub.importTrackFromInput(hash);
    ctx.setSelectedTrackAndCup(importedTrack.id, CUSTOM_TRACK_CUP_ID);
    if (ctx.state.gameMode === 'championship') ctx.state.gameMode = 'quick-race';
    const authorSuffix = importedTrack.authorHandle ? ` by @${importedTrack.authorHandle}` : '';
    ctx.state.statusBanner = `🛠️ Loaded custom forged circuit "${importedTrack.name}"${authorSuffix} — hit START RACE!`;
    ctx.refreshMenu();
  } catch (err) {
    ctx.state.statusBanner = `Could not load shared track: ${err instanceof Error ? err.message : String(err)}`;
    ctx.refreshMenu();
  }
}

async function handleRaceInviteUrlHash(
  ctx: DeepLinkContext,
  raceInvite: { kind: 'aturi' | 'code'; value: string },
): Promise<void> {
  ctx.state.gameMode = 'online-p2p';
  if (raceInvite.kind === 'aturi' && !ctx.auth.isSignedIn()) {
    ctx.state.pendingRaceAtUri = raceInvite.value;
    try {
      sessionStorage.setItem('bsc_pending_race_uri_v1', raceInvite.value);
    } catch {
      // ignore
    }
    ctx.state.statusBanner =
      'Sign in with Bluesky to auto-join the live SkyMatch #match=at://... P2P lobby!';
    ctx.refreshMenu();
    return;
  }
  const res = await ctx.joinP2PInput(raceInvite.value);
  if (!res.ok) {
    ctx.state.statusBanner = `Live race invite failed: ${res.message}`;
    ctx.refreshMenu();
  }
}

async function handleGhostUrlHash(
  ctx: DeepLinkContext,
  target: { kind: 'aturi' | 'proof' | 'code'; value: string },
): Promise<void> {
  try {
    const imported =
      target.kind === 'aturi'
        ? await ctx.leaderboard.importAtUriGhost(target.value)
        : target.kind === 'proof'
          ? await ctx.leaderboard.importInputProofCode(target.value)
          : await ctx.leaderboard.importGhostCode(target.value);

    const { ghost, record } = imported;
    ctx.state.importedGhost = ghost;
    ctx.state.latestGhostCode = record.ghostCode ?? (target.kind === 'code' ? target.value : null);
    const matchedTrack = ALL_TRACKS.find((t) => t.id === ghost.trackId);
    if (matchedTrack) {
      ctx.setSelectedTrackAndCup(matchedTrack.id, matchedTrack.cupId);
    } else {
      ctx.state.leaderboardTrackFilter = ghost.trackId;
    }
    ctx.state.gameMode = 'time-attack';
    ctx.state.ghostTarget = 'custom';
    const sourceLabel = resolveGhostSourceLabel(target.kind, record.replayVerified);
    ctx.state.statusBanner = `LOADED ${sourceLabel}: ${ghost.handle} (${formatLapTime(ghost.lapMs)}) · READY IN TIME ATTACK!`;
    ctx.exitRaceQuietlyToMenu();
    ctx.refreshMenu();
  } catch (err) {
    ctx.state.statusBanner = `Ghost link invalid: ${err instanceof Error ? err.message : 'corrupted code'}`;
    if (ctx.state.mode === 'menu') ctx.refreshMenu();
  }
}

export async function checkAppUrlHash(ctx: DeepLinkContext): Promise<void> {
  const hash = window.location.hash;
  if (extractTrackTargetFromHash(hash)) {
    await handleTrackUrlHash(ctx, hash);
    return;
  }
  if (/(?:^|[#&])(?:match|race)=/.test(hash)) {
    const { extractRaceInviteFromHash } = await import('../net/protocol');
    const raceInvite = extractRaceInviteFromHash(hash);
    if (raceInvite) {
      await handleRaceInviteUrlHash(ctx, raceInvite);
      return;
    }
  }
  const target = extractGhostTargetFromHash(hash);
  if (target) await handleGhostUrlHash(ctx, target);
}
