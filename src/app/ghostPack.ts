import { ALL_CARS } from '../content/cars';
import type { RaceSimulation } from '../sim/raceState';
import type { ChassisArchetype, GameMode, GhostReplayData, GhostTargetKind } from '../sim/types';
import type { AtprotoLeaderboardProvider } from '../storage/atprotoLeaderboard';
import { decodeGhostCode, synthesizeParGhost } from '../storage/ghostCodec';

export interface GhostPackEntry {
  ghost: GhostReplayData;
  archetype: ChassisArchetype;
  accentHex: string;
}

function defaultAccentForGhost(handle: string): string {
  if (handle === 'GOLD PAR') return '#ffd43b';
  if (handle === 'SILVER PAR') return '#cbd5e1';
  if (handle === 'BRONZE PAR') return '#fb923c';
  if (handle === 'PB' || handle === 'YOU (PB)') return '#34d399';
  return '#00f5ff';
}

function resolveGhostArchetype(carId: string, fallback: ChassisArchetype): ChassisArchetype {
  return ALL_CARS.find((c) => c.id === carId)?.archetype ?? fallback;
}

async function tryDecodeGhost(code: string | undefined): Promise<GhostReplayData | null> {
  if (!code) return null;
  try {
    return await decodeGhostCode(code);
  } catch {
    return null;
  }
}

async function resolveTimeAttackGhost(params: {
  gameMode: GameMode;
  ghostTarget: GhostTargetKind;
  importedGhost: GhostReplayData | null;
  sim: RaceSimulation;
  leaderboard: AtprotoLeaderboardProvider;
}): Promise<GhostReplayData | null> {
  const { gameMode, ghostTarget, importedGhost, sim, leaderboard } = params;
  if (gameMode !== 'time-attack' || ghostTarget === 'none') return null;
  const trackId = sim.config.track.id;

  if (ghostTarget === 'custom' && importedGhost && importedGhost.trackId === trackId) {
    return importedGhost;
  }

  if (ghostTarget === 'pb') {
    const best = await leaderboard.fetchPersonalBest(trackId);
    const decoded = await tryDecodeGhost(best?.ghostCode);
    if (decoded) return decoded;
    return synthesizeParGhost(sim.spline, 'silver', sim.playerCar.spec.id);
  }

  if (ghostTarget === 'gold' || ghostTarget === 'silver' || ghostTarget === 'bronze') {
    return synthesizeParGhost(sim.spline, ghostTarget, sim.playerCar.spec.id);
  }

  return null;
}

function findNextFasterRivalIndex(
  board: ReadonlyArray<{ lapMs: number; ghostCode?: string }>,
  pbMs: number,
): number {
  for (let i = board.length - 1; i >= 0; i--) {
    if (board[i].lapMs < pbMs && board[i].ghostCode) return i;
  }
  return -1;
}

async function decodeNamedRival(
  rec: { handle: string; ghostCode?: string } | undefined,
): Promise<GhostReplayData | null> {
  if (!rec) return null;
  const g = await tryDecodeGhost(rec.ghostCode);
  return g ? { ...g, handle: rec.handle } : null;
}

async function appendCachedPackRivals(params: {
  trackId: string;
  pbMs: number;
  signedIn?: boolean;
  leaderboard: AtprotoLeaderboardProvider;
  pushUnique: (ghost: GhostReplayData, accentHex: string) => void;
}): Promise<GhostReplayData | null> {
  let board = params.signedIn
    ? await params.leaderboard.fetchCachedTrackLeaderboard(params.trackId, {
        limit: 20,
        followingOnly: true,
      })
    : [];
  if (board.length === 0) {
    board = await params.leaderboard.fetchCachedTrackLeaderboard(params.trackId, { limit: 20 });
  }

  const nextFasterIdx = findNextFasterRivalIndex(board, params.pbMs);
  const nextFasterRec = nextFasterIdx >= 0 ? board[nextFasterIdx] : undefined;
  const topLeader = board.find((r) => r.ghostCode);

  const nextNamed = await decodeNamedRival(nextFasterRec);
  if (nextNamed) params.pushUnique(nextNamed, '#00f5ff');

  const distinctLeader = topLeader && topLeader !== nextFasterRec ? topLeader : undefined;
  const leaderNamed = await decodeNamedRival(distinctLeader);
  if (leaderNamed) params.pushUnique(leaderNamed, '#ff4fd8');

  return nextNamed ?? leaderNamed;
}

/**
 * Lazy-loaded Time Attack ghost pack builder (up to 4 simultaneous ghosts: PB + next faster rival
 * + #1 leader + par benchmark). Kept outside entry chunk to protect cold-load bundle budget.
 */
export async function resolveTimeAttackGhostPack(params: {
  gameMode: GameMode;
  ghostTarget: GhostTargetKind;
  importedGhost: GhostReplayData | null;
  sim: RaceSimulation;
  leaderboard: AtprotoLeaderboardProvider;
  signedIn?: boolean;
}): Promise<{ primaryGhost: GhostReplayData | null; pack: GhostPackEntry[] }> {
  const { gameMode, ghostTarget, importedGhost, sim, leaderboard, signedIn } = params;
  if (gameMode !== 'time-attack' || ghostTarget === 'none') {
    return { primaryGhost: null, pack: [] };
  }
  const fallbackArch = sim.playerCar.spec.archetype;

  if (ghostTarget !== 'rival-pack') {
    const single = await resolveTimeAttackGhost({
      gameMode,
      ghostTarget,
      importedGhost,
      sim,
      leaderboard,
    });
    if (!single) return { primaryGhost: null, pack: [] };
    return {
      primaryGhost: single,
      pack: [
        {
          ghost: single,
          archetype: resolveGhostArchetype(single.carId, fallbackArch),
          accentHex: defaultAccentForGhost(single.handle),
        },
      ],
    };
  }

  const trackId = sim.config.track.id;
  const pack: GhostPackEntry[] = [];
  const seen = new Set<string>();
  const pushUnique = (ghost: GhostReplayData, accentHex: string) => {
    const key = `${ghost.handle}:${Math.round(ghost.lapMs)}`;
    if (seen.has(key) || pack.length >= 4) return;
    seen.add(key);
    pack.push({
      ghost,
      archetype: resolveGhostArchetype(ghost.carId, fallbackArch),
      accentHex,
    });
  };

  const pbRec = await leaderboard.fetchPersonalBest(trackId);
  const pbGhost = await tryDecodeGhost(pbRec?.ghostCode);
  if (pbGhost) pushUnique({ ...pbGhost, handle: 'YOU (PB)' }, '#34d399');

  const targetRival = await appendCachedPackRivals({
    trackId,
    pbMs: pbGhost?.lapMs ?? Infinity,
    signedIn,
    leaderboard,
    pushUnique,
  });

  const parTier = pbGhost && pbGhost.lapMs > sim.config.track.parTimesMs.silver ? 'silver' : 'gold';
  const parGhost = synthesizeParGhost(sim.spline, parTier, sim.playerCar.spec.id);
  pushUnique(parGhost, parTier === 'gold' ? '#ffd43b' : '#cbd5e1');

  return { primaryGhost: targetRival ?? parGhost, pack };
}
