import type { DatabaseSync } from 'node:sqlite';
import { CostPolicyViolationError } from '../../core/errors/domain-error.ts';
import type { Logger } from '../../core/logging/logger.ts';
import type { AuditLogStore } from '../../core/security/audit-log.ts';
import { nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import {
  validateWorkerResult,
  type WorkerAdapter,
  type WorkerAssetReference,
  type WorkerJobContract,
} from '../cloud-workers/index.ts';
import type { CostGuard, SpendApprovalToken } from '../cost-guard/index.ts';
import type { AssetAndModelRegistry, AssetKind } from '../registry/index.ts';
import { CheckpointManager } from './checkpoint-manager.ts';
import {
  JobStateManager,
  type CreateJobInput,
  type JobPriority,
  type JobRecord,
  type JobStageRecord,
} from './job-lifecycle.ts';
import {
  AvailabilityChecker,
  CapabilityMatcher,
  FallbackManager,
  ProviderRegistry,
  QuotaMonitor,
  ResourceAnalytics,
  type AnalyticsSummary,
  type ProviderSelectionOutcome,
} from './provider-components.ts';

const PRIORITY_RANK: Record<JobPriority, number> = {
  high: 1,
  normal: 2,
  low: 3,
};

export interface DispatchOutcome {
  job: JobRecord | null;
  selection: ProviderSelectionOutcome | null;
  systemState: 'SLEEP' | 'WAKE_COMPLETE' | 'QUEUED_WAITING';
}

/**
 * SYSTEM 1: RESOURCE MANAGER (WAKE–WORK–SLEEP Coordinator).
 * Coordinates all 10 resource management components with zero-spend enforcement,
 * checkpoint recovery, and scale-to-zero worker release.
 */
export class ResourceManager {
  readonly providerRegistry: ProviderRegistry;
  readonly capabilityMatcher: CapabilityMatcher;
  readonly availabilityChecker: AvailabilityChecker;
  readonly quotaMonitor: QuotaMonitor;
  readonly costGuard: CostGuard;
  readonly jobStateManager: JobStateManager;
  readonly checkpointManager: CheckpointManager;
  readonly fallbackManager: FallbackManager;
  readonly analytics: ResourceAnalytics;

  private readonly registry: AssetAndModelRegistry;
  private readonly logger: Logger;

  constructor(deps: {
    db: DatabaseSync;
    costGuard: CostGuard;
    registry: AssetAndModelRegistry;
    auditLog: AuditLogStore;
    logger: Logger;
  }) {
    this.providerRegistry = new ProviderRegistry();
    this.capabilityMatcher = new CapabilityMatcher();
    this.availabilityChecker = new AvailabilityChecker();
    this.quotaMonitor = new QuotaMonitor(deps.db);
    this.costGuard = deps.costGuard;
    this.jobStateManager = new JobStateManager(deps.db, deps.auditLog);
    this.checkpointManager = new CheckpointManager(deps.db);
    this.fallbackManager = new FallbackManager(deps.costGuard);
    this.analytics = new ResourceAnalytics();
    this.registry = deps.registry;
    this.logger = deps.logger.child({ system: 'resource-manager' });
  }

  registerWorkerAdapter(adapter: WorkerAdapter): void {
    this.providerRegistry.register(adapter);
  }

  /**
   * Submits and validates a job, placing it into QUEUED state without allocating any worker yet.
   */
  submitJob(input: CreateJobInput): { job: JobRecord; deduplicated: boolean } {
    const { job, deduplicated } = this.jobStateManager.createJob(input);
    if (deduplicated) {
      return { job, deduplicated: true };
    }

    const validating = this.jobStateManager.transition(job.id, 'VALIDATING');
    if (input.stageNames.length === 0) {
      const failed = this.jobStateManager.transition(validating.id, 'FAILED', {
        error: { code: 'INVALID_JOB', message: 'Job must specify at least one processing stage' },
      });
      return { job: failed, deduplicated: false };
    }

    const queued = this.jobStateManager.transition(validating.id, 'QUEUED');
    return { job: queued, deduplicated: false };
  }

  /**
   * Executes one WAKE–WORK–SLEEP cycle for the highest-priority runnable job.
   * When no runnable jobs exist, stays in SLEEP with 0 active workers.
   */
  async dispatchNextJob(options?: {
    approvalToken?: SpendApprovalToken;
    requireHumanApprovalOnSuccess?: boolean;
  }): Promise<DispatchOutcome> {
    const runnable = this.pickNextRunnableJob();
    if (!runnable) {
      return { job: null, selection: null, systemState: 'SLEEP' };
    }

    return this.executeJobCycle(runnable, options);
  }

  /** Dispatches one specific queued job without accidentally waking unrelated queued work. */
  async dispatchJob(
    jobId: string,
    options?: {
      approvalToken?: SpendApprovalToken;
      requireHumanApprovalOnSuccess?: boolean;
    },
  ): Promise<DispatchOutcome> {
    const job = this.jobStateManager.getJob(jobId);
    if (job.state !== 'QUEUED' && job.state !== 'WAITING_FOR_WORKER') {
      return { job, selection: null, systemState: 'SLEEP' };
    }
    return this.executeJobCycle(job, options);
  }

  /**
   * Recovers an INTERRUPTED job from its latest valid checkpoint,
   * running only remaining stages on an eligible replacement worker.
   */
  async recoverJob(
    jobId: string,
    options?: {
      approvalToken?: SpendApprovalToken;
      requireHumanApprovalOnSuccess?: boolean;
    },
  ): Promise<DispatchOutcome> {
    let job = this.jobStateManager.getJob(jobId);
    if (job.state === 'INTERRUPTED') {
      job = this.jobStateManager.transition(job.id, 'RECOVERING');
    }
    return this.executeJobCycle(job, options);
  }

  /**
   * Marks an AWAITING_APPROVAL job as COMPLETED after human approval.
   */
  completeApprovedJob(jobId: string): JobRecord {
    return this.jobStateManager.transition(jobId, 'COMPLETED');
  }

  getActiveWorkerCount(): number {
    return this.providerRegistry
      .listAdapters()
      .reduce((sum, a) => sum + a.getActiveWorkerCount(), 0);
  }

  getSystemMode(): 'SLEEP' | 'WORKING' {
    return this.getActiveWorkerCount() === 0 ? 'SLEEP' : 'WORKING';
  }

  getAnalytics(): AnalyticsSummary {
    return this.analytics.summarize(
      this.jobStateManager.listJobs(),
      this.providerRegistry.listAdapters(),
    );
  }

  private pickNextRunnableJob(): JobRecord | null {
    const queued = this.jobStateManager.listJobs('QUEUED');
    const waiting = this.jobStateManager.listJobs('WAITING_FOR_WORKER');
    const candidates = [...queued, ...waiting];
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pDiff !== 0) return pDiff;
      return a.createdAt.localeCompare(b.createdAt);
    });
    return candidates[0] ?? null;
  }

  private async executeJobCycle(
    initialJob: JobRecord,
    options?: {
      approvalToken?: SpendApprovalToken;
      requireHumanApprovalOnSuccess?: boolean;
    },
  ): Promise<DispatchOutcome> {
    let job = this.jobStateManager.transition(initialJob.id, 'RESOURCE_SELECTION');

    const allAdapters = this.providerRegistry.listAdapters();
    const capable = this.capabilityMatcher.match(allAdapters, job.requiredCapabilities);

    // If capable providers exist only as paid/unknown and are blocked, enforce CostGuard explicitly
    if (capable.length > 0 && capable.every((a) => a.descriptor.costTier === 'paid' || a.descriptor.costTier === 'unknown')) {
      for (const candidate of capable) {
        try {
          this.costGuard.assertAuthorized({
            providerId: candidate.descriptor.id,
            operation: 'worker.dispatch',
            costTier: candidate.descriptor.costTier,
            surface: 'batch_compute',
            ...(options?.approvalToken ? { approvalToken: options.approvalToken } : {}),
          });
        } catch (err) {
          if (err instanceof CostPolicyViolationError) {
            job = this.jobStateManager.transition(job.id, 'WAITING_FOR_WORKER');
            return {
              job,
              selection: {
                selected: null,
                action: 'WAIT_IN_QUEUE',
                rejectedReasons: [{ providerId: candidate.descriptor.id, reason: err.message }],
              },
              systemState: 'QUEUED_WAITING',
            };
          }
        }
      }
    }

    const availability = await this.availabilityChecker.checkAll(capable);
    const selection = this.fallbackManager.selectProvider({
      capableAdapters: capable,
      availability,
      ...(options?.approvalToken ? { approvalToken: options.approvalToken } : {}),
    });

    if (!selection.selected) {
      job = this.jobStateManager.transition(job.id, 'WAITING_FOR_WORKER');
      this.logger.info('No eligible free worker available; job waiting safely in queue', {
        jobId: job.id,
        rejectedReasons: selection.rejectedReasons,
      });
      return { job, selection, systemState: 'QUEUED_WAITING' };
    }

    const adapter = selection.selected;
    const latestCheckpoint = this.checkpointManager.getLatestCheckpoint(job.id);
    const allStageNames = job.stages.map((s) => s.stageName);
    const stagesToRun = this.checkpointManager.computeRemainingStages(
      allStageNames,
      latestCheckpoint,
    );

    const workerId = await adapter.allocateWorker(job.id);
    try {
      job = this.jobStateManager.transition(job.id, 'RUNNING', {
        assignedProviderId: adapter.descriptor.id,
        assignedWorkerId: workerId,
      });

      const inputAssets = this.resolveInputAssetRefs(job);
      const contract: WorkerJobContract = {
        schemaVersion: SCHEMA_VERSION,
        jobId: job.id,
        jobType: job.jobType,
        idempotencyKey: job.idempotencyKey,
        inputAssets,
        requiredCapabilities: job.requiredCapabilities,
        requiredSoftware: [],
        stagesToRun,
        instructions: job.payload,
        outputDestination: {
          projectId: job.projectId,
          storageBackend: 'local_fs',
          basePrefix: `APPLICATIONS/VIDEO-EDITOR/INTERMEDIATE/${job.projectId}`,
        },
        checkpoint: latestCheckpoint
          ? {
              checkpointId: latestCheckpoint.id,
              stageName: latestCheckpoint.stageName,
              sequence: latestCheckpoint.sequence,
              completedStages: latestCheckpoint.completedStages,
              intermediateAssetIds: latestCheckpoint.intermediateAssetIds,
              cursorState: latestCheckpoint.cursorState,
            }
          : null,
        executionLimits: {
          maxDurationSeconds: 1800,
          maxOutputBytes: 512 * 1024 * 1024,
        },
      };

      const rawResult = await adapter.executeJob(workerId, contract);
      const result = validateWorkerResult(rawResult);

      // Persist produced assets into Asset Registry (idempotent against stage outputs)
      const newlyProducedIds: string[] = [];
      const producedIdsByStage = new Map<string, string[]>();
      for (const draft of result.producedAssets) {
        const content = draft.contentBase64
          ? Buffer.from(draft.contentBase64, 'base64')
          : undefined;
        const registered = await this.registry.registerAsset({
          projectId: job.projectId,
          kind: draft.kind as AssetKind,
          fileName: draft.fileName,
          mimeType: draft.mimeType,
          ...(content ? { content } : {}),
          ...(draft.storageRef ? { storageRef: draft.storageRef } : {}),
          ...(draft.contentHash ? { contentHash: draft.contentHash } : {}),
          ...(draft.sizeBytes !== undefined ? { sizeBytes: draft.sizeBytes } : {}),
          metadata: { ...(draft.metadata ?? {}), jobId: job.id, providerId: adapter.descriptor.id },
        });
        newlyProducedIds.push(registered.id);
        const stageName = draft.metadata?.stageName;
        if (typeof stageName === 'string') {
          const stageIds = producedIdsByStage.get(stageName) ?? [];
          stageIds.push(registered.id);
          producedIdsByStage.set(stageName, stageIds);
        }
      }

      // Record usage in QuotaMonitor
      const windowKey = nowIso().slice(0, 10);
      this.quotaMonitor.recordUsage({
        providerId: adapter.descriptor.id,
        metric: 'gpu_seconds',
        delta: result.resourceUsage.gpuSeconds,
        limitAmount: null,
        confidence: result.resourceUsage.isEstimated ? 'estimated' : 'known',
        windowKey,
      });

      // Save checkpoint if provided
      let savedCheckpointId = job.latestCheckpointId;
      if (result.checkpoint) {
        job = this.jobStateManager.transition(job.id, 'CHECKPOINTING');
        const allIntermediateIds = [
          ...(latestCheckpoint?.intermediateAssetIds ?? []),
          ...newlyProducedIds,
        ];
        const saved = this.checkpointManager.saveCheckpoint({
          jobId: job.id,
          stageName: result.checkpoint.stageName,
          completedStages: result.checkpoint.completedStages,
          intermediateAssetIds: allIntermediateIds,
          cursorState: result.checkpoint.cursorState,
        });
        savedCheckpointId = saved.id;
      }

      // Update per-stage status cleanly
      const completedSet = new Set(result.completedStages);
      const previouslyCompleted = new Set(latestCheckpoint?.completedStages ?? []);
      const updatedStages: JobStageRecord[] = job.stages.map((s) => {
        if (previouslyCompleted.has(s.stageName) && s.status === 'completed') {
          return s;
        }
        if (completedSet.has(s.stageName)) {
          return {
            ...s,
            status: 'completed',
            providerId: adapter.descriptor.id,
            completedAt: nowIso(),
            checkpointId: savedCheckpointId,
            resourceUsage: result.resourceUsage,
            outputAssetIds: [...s.outputAssetIds, ...(producedIdsByStage.get(s.stageName) ?? [])],
          };
        }
        if (result.status === 'interrupted') {
          return { ...s, status: 'interrupted' };
        }
        if (result.status === 'failed') {
          return {
            ...s,
            status: 'failed',
            error: result.error?.message ?? 'Stage failed',
          };
        }
        return s;
      });

      if (result.status === 'interrupted') {
        job = this.jobStateManager.transition(job.id, 'INTERRUPTED', {
          stages: updatedStages,
          latestCheckpointId: savedCheckpointId,
          assignedWorkerId: null,
        });
        return { job, selection, systemState: 'WAKE_COMPLETE' };
      }

      if (result.status === 'failed') {
        job = this.jobStateManager.transition(job.id, 'FAILED', {
          stages: updatedStages,
          latestCheckpointId: savedCheckpointId,
          assignedWorkerId: null,
          error: result.error ?? { code: 'WORKER_FAILED', message: 'Worker failed' },
        });
        return { job, selection, systemState: 'WAKE_COMPLETE' };
      }

      const terminalOrApproval = options?.requireHumanApprovalOnSuccess
        ? 'AWAITING_APPROVAL'
        : 'COMPLETED';
      job = this.jobStateManager.transition(job.id, terminalOrApproval, {
        stages: updatedStages,
        latestCheckpointId: savedCheckpointId,
        assignedWorkerId: null,
      });

      return { job, selection, systemState: 'WAKE_COMPLETE' };
    } finally {
      // RETURN TO SLEEP: always release worker even on errors/interruptions
      await adapter.releaseWorker(workerId);
    }
  }

  private resolveInputAssetRefs(job: JobRecord): WorkerAssetReference[] {
    const rawIds = job.payload.inputAssetIds;
    if (!Array.isArray(rawIds)) return [];
    const refs: WorkerAssetReference[] = [];
    for (const id of rawIds) {
      if (typeof id === 'string') {
        const asset = this.registry.getAssetById(id);
        refs.push({
          assetId: asset.id,
          kind: asset.kind,
          storageBackend: asset.storageBackend,
          storageRef: asset.storageRef,
          contentHash: asset.contentHash,
        });
      }
    }
    return refs;
  }
}
