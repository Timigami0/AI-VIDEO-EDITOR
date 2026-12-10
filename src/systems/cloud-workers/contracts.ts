import { ExternalValidationError } from '../../core/errors/domain-error.ts';
import type {
  CostClassification,
  ExecutionMode,
  LimitConfidence,
} from '../../core/types/common.ts';

export type ProviderAvailabilityStatus = 'available' | 'busy' | 'unavailable' | 'unknown';

export interface ProviderQuotaLimit {
  metric: string;
  limitAmount: number | null;
  confidence: LimitConfidence;
  notes: string;
}

export interface ProviderDescriptor {
  id: string;
  name: string;
  kind: 'worker_compute' | 'ai_model' | 'storage';
  costTier: CostClassification;
  executionMode: ExecutionMode;
  isSimulated: boolean;
  capabilities: ReadonlyArray<string>;
  softwareVersions: Record<string, string>;
  knownLimits: ReadonlyArray<ProviderQuotaLimit>;
}

export interface AvailabilityReport {
  providerId: string;
  status: ProviderAvailabilityStatus;
  evidenceSource: string;
  checkedAt: string;
  reason?: string;
}

export interface SoftwareRequirement {
  name: string;
  minVersion?: string;
}

export interface WorkerAssetReference {
  assetId: string;
  kind: string;
  storageBackend: string;
  storageRef: string;
  contentHash: string;
}

export interface WorkerCheckpointSnapshot {
  checkpointId: string;
  stageName: string;
  sequence: number;
  completedStages: string[];
  intermediateAssetIds: string[];
  cursorState: Record<string, unknown>;
}

export interface WorkerJobContract {
  schemaVersion: string;
  jobId: string;
  jobType: string;
  idempotencyKey: string;
  inputAssets: WorkerAssetReference[];
  requiredCapabilities: string[];
  requiredSoftware: SoftwareRequirement[];
  stagesToRun: string[];
  instructions: Record<string, unknown>;
  outputDestination: {
    projectId: string;
    storageBackend: string;
    basePrefix: string;
  };
  checkpoint: WorkerCheckpointSnapshot | null;
  executionLimits: {
    maxDurationSeconds: number;
    maxOutputBytes: number;
  };
}

export interface ProducedAssetDraft {
  kind: string;
  fileName: string;
  mimeType: string;
  contentBase64?: string;
  storageRef?: string;
  contentHash?: string;
  sizeBytes?: number;
  metadata?: Record<string, unknown>;
}

export interface WorkerResultContract {
  schemaVersion: string;
  jobId: string;
  workerId: string;
  providerId: string;
  status: 'completed' | 'interrupted' | 'failed';
  completedStages: string[];
  producedAssets: ProducedAssetDraft[];
  checkpoint: {
    stageName: string;
    completedStages: string[];
    intermediateAssetIds: string[];
    cursorState: Record<string, unknown>;
  } | null;
  logs: string[];
  resourceUsage: {
    wallSeconds: number;
    gpuSeconds: number;
    isEstimated: boolean;
  };
  error?: {
    code: string;
    message: string;
  };
}

export interface WorkerAdapter {
  readonly descriptor: ProviderDescriptor;
  checkAvailability(): Promise<AvailabilityReport>;
  allocateWorker(jobId: string): Promise<string>;
  executeJob(workerId: string, contract: WorkerJobContract): Promise<WorkerResultContract>;
  releaseWorker(workerId: string): Promise<void>;
  getActiveWorkerCount(): number;
}

/**
 * Validates an external worker result payload before mutating job/checkpoint state.
 */
export function validateWorkerResult(raw: unknown): WorkerResultContract {
  if (!raw || typeof raw !== 'object') {
    throw new ExternalValidationError('WorkerResult must be a non-null object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.jobId !== 'string' || !obj.jobId) {
    throw new ExternalValidationError('WorkerResult missing valid jobId');
  }
  if (typeof obj.workerId !== 'string' || !obj.workerId) {
    throw new ExternalValidationError('WorkerResult missing valid workerId');
  }
  if (typeof obj.providerId !== 'string' || !obj.providerId) {
    throw new ExternalValidationError('WorkerResult missing valid providerId');
  }
  if (obj.status !== 'completed' && obj.status !== 'interrupted' && obj.status !== 'failed') {
    throw new ExternalValidationError(`Invalid WorkerResult status: ${String(obj.status)}`);
  }
  if (!Array.isArray(obj.completedStages)) {
    throw new ExternalValidationError('WorkerResult completedStages must be an array');
  }
  if (!Array.isArray(obj.producedAssets)) {
    throw new ExternalValidationError('WorkerResult producedAssets must be an array');
  }
  if (!obj.resourceUsage || typeof obj.resourceUsage !== 'object') {
    throw new ExternalValidationError('WorkerResult missing resourceUsage');
  }
  return raw as WorkerResultContract;
}
