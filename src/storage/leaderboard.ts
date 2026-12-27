import type { GhostReplayData, LapRecord } from '../sim/types';
import { decodeGhostCode } from './ghostCodec';

export const ATPROTO_LAP_NSID = 'com.mike10010100.blueskycircuit.lap';

export interface LeaderboardProvider {
  readonly mode: 'local' | 'atproto';
  fetchTopRuns(trackId: string, limit?: number): Promise<LapRecord[]>;
  submitRun(entry: Omit<LapRecord, 'uri' | 'createdAt'>): Promise<LapRecord>;
  deleteRun?(id: string): Promise<void>;
}

const DB_NAME = 'bluesky_circuit_lb_v1';
const DB_VERSION = 1;
const STORE_NAME = 'runs';

export function readIdbRecordsByTrack(
  db: IDBDatabase,
  storeName: string,
  trackId: string,
): Promise<LapRecord[]> {
  return new Promise<LapRecord[]>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const idx = tx.objectStore(storeName).index('by_track');
      const req = idx.getAll(IDBKeyRange.only(trackId));
      req.addEventListener('success', () => resolve((req.result as LapRecord[]) ?? []), {
        once: true,
      });
      req.addEventListener('error', () => resolve([]), { once: true });
    } catch {
      resolve([]);
    }
  });
}

/**
 * Local IndexedDB LeaderboardProvider using the exact ATProto-ready LapRecord schema.
 * Automatically falls back to an in-memory store when IndexedDB is unavailable (Node tests / private mode).
 */
export class LocalLeaderboardProvider implements LeaderboardProvider {
  readonly mode = 'local' as const;
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memoryFallback: LapRecord[] = [];

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }

    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.addEventListener(
          'upgradeneeded',
          () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
              store.createIndex('by_track', 'trackId', { unique: false });
            }
          },
          { once: true },
        );
        req.addEventListener('success', () => resolve(req.result), { once: true });
        req.addEventListener('error', () => resolve(null), { once: true });
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async fetchTopRuns(trackId: string, limit = 20): Promise<LapRecord[]> {
    const db = await this.openDb();
    const rows = !db
      ? this.memoryFallback.filter((r) => r.trackId === trackId)
      : await readIdbRecordsByTrack(db, STORE_NAME, trackId);

    return rows
      .sort((a, b) => a.lapMs - b.lapMs || a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
  }

  async fetchPersonalBest(trackId: string): Promise<LapRecord | null> {
    const top = await this.fetchTopRuns(trackId, 1);
    return top[0] ?? null;
  }

  async listRecordedTrackIds(): Promise<string[]> {
    const db = await this.openDb();
    let rows: LapRecord[];
    if (!db) {
      rows = this.memoryFallback;
    } else {
      rows = await new Promise<LapRecord[]>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).getAll();
          req.addEventListener('success', () => resolve((req.result as LapRecord[]) ?? []), {
            once: true,
          });
          req.addEventListener('error', () => resolve([]), { once: true });
        } catch {
          resolve([]);
        }
      });
    }
    return Array.from(new Set(rows.map((r) => r.trackId).filter(Boolean)));
  }

  async submitRun(entry: Omit<LapRecord, 'uri' | 'createdAt'>): Promise<LapRecord> {
    const id =
      entry.id ?? `local-${entry.trackId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const record: LapRecord = {
      ...entry,
      id,
      $type: entry.$type ?? ATPROTO_LAP_NSID,
      handle: (entry.handle || 'YOU').slice(0, 24),
      createdAt: new Date().toISOString(),
    };

    // Deduplicate identical imported ghost codes cleanly
    const existing = await this.fetchTopRuns(entry.trackId, 50);
    if (record.ghostCode) {
      const dup = existing.find((r) => r.ghostCode === record.ghostCode);
      if (dup) return dup;
    }

    const db = await this.openDb();
    if (!db) {
      this.memoryFallback.push(record);
      return record;
    }

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(record);
        tx.addEventListener('complete', () => resolve(), { once: true });
        tx.addEventListener('error', () => resolve(), { once: true });
      } catch {
        this.memoryFallback.push(record);
        resolve();
      }
    });

    return record;
  }

  async deleteRun(id: string): Promise<void> {
    this.memoryFallback = this.memoryFallback.filter((r) => r.id !== id);
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.addEventListener('complete', () => resolve(), { once: true });
        tx.addEventListener('error', () => resolve(), { once: true });
      } catch {
        resolve();
      }
    });
  }

  /**
   * Decode, verify checksum, and save a shared `BSC1:...` Ghost Code straight into the local leaderboard.
   */
  async importGhostCode(rawCode: string): Promise<{ record: LapRecord; ghost: GhostReplayData }> {
    const ghost = await decodeGhostCode(rawCode);
    const cleaned = rawCode.trim().match(/(BSC1:[A-Za-z0-9_-]+)/)?.[1] ?? rawCode.trim();
    const record = await this.submitRun({
      handle: ghost.handle,
      trackId: ghost.trackId,
      carId: ghost.carId,
      lapMs: ghost.lapMs,
      sectorMs: ghost.sectorMs,
      simVersion: ghost.simVersion,
      ghostCode: cleaned,
    });
    return { record, ghost };
  }
}
