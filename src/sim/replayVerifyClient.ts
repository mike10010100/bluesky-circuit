import { getCanonicalTrack } from './ghostVerifier';
import type { DeterministicReplayResult } from './inputProof';
import type { ReplayWorkerRequest, ReplayWorkerResponse } from './replayVerifyWorker';
import type { LapRecord } from './types';

interface PendingJob {
  resolve: (res: DeterministicReplayResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const JOB_TIMEOUT_MS = 10_000;

let workerInstance: Worker | null = null;
let workerUnavailable = false;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function resetWorker(reason: string): void {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // ignore
    }
    workerInstance = null;
  }
  for (const [id, job] of pendingJobs) {
    clearTimeout(job.timer);
    pendingJobs.delete(id);
    job.resolve({ ok: false, reason });
  }
}

function getWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === 'undefined' || typeof window === 'undefined') {
    return null;
  }
  if (workerInstance) return workerInstance;
  try {
    const w = new Worker(new URL('./replayVerifyWorker.ts', import.meta.url), {
      type: 'module',
    });
    w.addEventListener('message', (ev: MessageEvent<ReplayWorkerResponse>) => {
      const msg = ev.data;
      const job = pendingJobs.get(msg.id);
      if (!job) return;
      clearTimeout(job.timer);
      pendingJobs.delete(msg.id);
      job.resolve(msg.result);
    });
    w.addEventListener('error', () => {
      workerUnavailable = true;
      resetWorker('WORKER_RUNTIME_ERROR');
    });
    workerInstance = w;
    return w;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

/**
 * Verify a `BSC2:` deterministic 120 Hz input proof + SHA-256 execution chain off the main thread
 * using a dedicated Web Worker (transparently falls back to in-process execution in Node.js tests).
 */
export async function verifyInputProofAsync(
  inputProofCode: string,
  expected?: Partial<
    Pick<
      LapRecord,
      | 'trackId'
      | 'carId'
      | 'lapMs'
      | 'sectorMs'
      | 'simVersion'
      | 'ghostCode'
      | 'proofHash'
      | 'anchor'
    >
  >,
  opts?: { includeSimulatedGhost?: boolean },
): Promise<DeterministicReplayResult> {
  const worker = getWorker();
  if (!worker) {
    const { verifyInputProofDeterministic } = await import('./inputProof');
    return verifyInputProofDeterministic(inputProofCode, expected);
  }

  return new Promise<DeterministicReplayResult>((resolve) => {
    const id = nextJobId++;
    const timer = setTimeout(() => {
      pendingJobs.delete(id);
      resetWorker('WORKER_TIMEOUT');
      resolve({ ok: false, reason: 'WORKER_TIMEOUT' });
    }, JOB_TIMEOUT_MS);

    pendingJobs.set(id, { resolve, timer });
    const maybeTrack = expected?.trackId ? getCanonicalTrack(expected.trackId) : undefined;
    const req: ReplayWorkerRequest = {
      id,
      inputProofCode,
      expected,
      includeSimulatedGhost: opts?.includeSimulatedGhost ?? false,
      ...(maybeTrack?.isCustom ? { customTrack: maybeTrack } : {}),
    };
    worker.postMessage(req);
  });
}
