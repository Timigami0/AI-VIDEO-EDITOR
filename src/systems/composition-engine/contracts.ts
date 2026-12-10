import type { EditingPlan } from '../video-understanding/contracts.ts';

export interface CompositionRequest {
  projectId: string;
  plan: EditingPlan;
  outputFormat: 'mp4' | 'webm';
  resolution: {
    width: number;
    height: number;
  };
  fps: number;
}

export interface CompositionResult {
  assetId: string;
  outputPath: string;
  durationSec: number;
  fileSize: number;
  metadata: Record<string, unknown>;
}

export interface CompositionEngine {
  readonly name: string;
  render(request: CompositionRequest): Promise<CompositionResult>;
}
