/// <reference lib="webworker" />
import {
  verifyInputProofDeterministic,
  type DeterministicReplayResult,
} from './inputProof';
import type { LapRecord } from './types';

export interface ReplayWorkerRequest {
  id: number;
  inputProofCode: string;
  expected?: Partial<
    Pick<
      LapRecord,
      'trackId' | 'carId' | 'lapMs' | 'sectorMs' | 'simVersion' | 'ghostCode' | 'proofHash' | 'anchor'
    >
  >;
  includeSimulatedGhost?: boolean;
}

export interface ReplayWorkerResponse {
  id: number;
  result: DeterministicReplayResult;
}

self.onmessage = async (event: MessageEvent<ReplayWorkerRequest>) => {
  const req = event.data;
  try {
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
};
