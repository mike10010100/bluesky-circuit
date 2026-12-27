/// <reference lib="webworker" />
import { registerDynamicTrack } from './ghostVerifier';
import { verifyInputProofDeterministic, type DeterministicReplayResult } from './inputProof';
import type { LapRecord, TrackDefinition } from './types';

export interface ReplayWorkerRequest {
  id: number;
  inputProofCode: string;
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
  >;
  includeSimulatedGhost?: boolean;
  customTrack?: TrackDefinition;
}

export interface ReplayWorkerResponse {
  id: number;
  result: DeterministicReplayResult;
}

async function handleReplayWorkerMessage(event: MessageEvent<ReplayWorkerRequest>): Promise<void> {
  const req = event.data;
  try {
    if (req.customTrack) {
      registerDynamicTrack(req.customTrack);
    }
    const res = await verifyInputProofDeterministic(req.inputProofCode, req.expected);
    if (!req.includeSimulatedGhost && res.simulatedGhost) {
      // Omit large sample array when caller only needs pass/fail + fingerprint (saves structured-clone cost)
      const { simulatedGhost: _omit, ...slim } = res;
      const msg: ReplayWorkerResponse = { id: req.id, result: slim };
      self.postMessage(msg);
      return;
    }
    const msg: ReplayWorkerResponse = { id: req.id, result: res };
    self.postMessage(msg);
  } catch (err) {
    const msg: ReplayWorkerResponse = {
      id: req.id,
      result: {
        ok: false,
        reason: `WORKER_ERROR: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
    self.postMessage(msg);
  }
}

self.addEventListener('message', (event: MessageEvent<ReplayWorkerRequest>) => {
  if (event.origin && event.origin !== self.location?.origin) return;
  if (!event.data || typeof event.data !== 'object') return;
  void handleReplayWorkerMessage(event);
});
