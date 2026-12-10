import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createAILabPlatform, type AILabPlatform } from '../../src/index.ts';
import {
  SimulatedWorkerAdapter,
  type WorkerAdapter,
} from '../../src/systems/cloud-workers/index.ts';
import { verifyDocumentationIndex } from '../../src/systems/documentation/index.ts';

describe('Resource Manager, WAKE-WORK-SLEEP, Cost Blocking & Checkpoint Recovery', () => {
  let tmpDir: string;
  let platform: AILabPlatform;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-lab-int-'));
    platform = createAILabPlatform({
      envMap: {
        AI_LAB_ENV: 'test',
        AI_LAB_LOG_LEVEL: 'error',
        AI_LAB_DATA_DIR: tmpDir,
        AI_LAB_DB_PATH: path.join(tmpDir, 'test.db'),
        AI_LAB_ASSET_ROOT: path.join(tmpDir, 'assets'),
        AI_LAB_ALLOW_PAID_SERVICES: 'false',
        AI_LAB_ALLOW_UNKNOWN_COST: 'false',
        AI_LAB_AI_PROVIDER: 'mock',
      },
      includeSimulatedProviders: true,
      logSink: () => {},
    });
  });

  afterEach(async () => {
    platform.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('starts in SLEEP mode with zero active workers and stays idle when queue is empty', async () => {
    assert.equal(platform.resourceManager.getSystemMode(), 'SLEEP');
    assert.equal(platform.resourceManager.getActiveWorkerCount(), 0);

    const outcome = await platform.resourceManager.dispatchNextJob();
    assert.equal(outcome.systemState, 'SLEEP');
    assert.equal(outcome.job, null);
    assert.equal(platform.resourceManager.getActiveWorkerCount(), 0);
  });

  it('executes full job lifecycle, enforces idempotency, and returns to SLEEP on completion', async () => {
    const srcAsset = await platform.registry.registerAsset({
      projectId: 'proj_e2e',
      kind: 'original_video',
      fileName: 'input.mp4',
      mimeType: 'video/mp4',
      content: Buffer.from('sample-video-bytes'),
    });

    const firstSubmit = platform.resourceManager.submitJob({
      projectId: 'proj_e2e',
      jobType: 'video_understanding',
      idempotencyKey: 'idem_proj_e2e_1',
      requiredCapabilities: ['cpu', 'ffmpeg_sim'],
      stageNames: ['probe_metadata', 'extract_audio'],
      payload: { inputAssetIds: [srcAsset.id] },
    });
    assert.equal(firstSubmit.deduplicated, false);
    assert.equal(firstSubmit.job.state, 'QUEUED');

    // Duplicate idempotencyKey returns original job instead of creating duplicate
    const dupSubmit = platform.resourceManager.submitJob({
      projectId: 'proj_e2e',
      jobType: 'video_understanding',
      idempotencyKey: 'idem_proj_e2e_1',
      requiredCapabilities: ['cpu', 'ffmpeg_sim'],
      stageNames: ['probe_metadata', 'extract_audio'],
    });
    assert.equal(dupSubmit.deduplicated, true);
    assert.equal(dupSubmit.job.id, firstSubmit.job.id);

    const dispatch = await platform.resourceManager.dispatchNextJob({
      requireHumanApprovalOnSuccess: true,
    });
    assert.equal(dispatch.systemState, 'WAKE_COMPLETE');
    assert.equal(dispatch.job?.state, 'AWAITING_APPROVAL');
    assert.equal(platform.resourceManager.getActiveWorkerCount(), 0);
    assert.equal(platform.resourceManager.getSystemMode(), 'SLEEP');

    const completed = platform.resourceManager.completeApprovedJob(firstSubmit.job.id);
    assert.equal(completed.state, 'COMPLETED');
  });

  it('queues jobs safely without GPU consumption when free workers are unavailable and blocks paid fallback', async () => {
    // Make the simulated worker unavailable
    platform.simulatedWorker!.setAvailable(false);

    // Register a paid worker that DOES have the required capabilities
    let paidAllocated = false;
    const paidWorker: WorkerAdapter = {
      descriptor: {
        id: 'paid-cloud-gpu',
        name: 'Paid Cloud GPU',
        kind: 'worker_compute',
        costTier: 'paid',
        executionMode: 'unattended_batch',
        isSimulated: false,
        capabilities: ['cpu', 'gpu_t4', 'ffmpeg_sim'],
        softwareVersions: {},
        knownLimits: [],
      },
      async checkAvailability() {
        return {
          providerId: 'paid-cloud-gpu',
          status: 'available',
          evidenceSource: 'mock',
          checkedAt: new Date().toISOString(),
        };
      },
      async allocateWorker() {
        paidAllocated = true;
        return 'paid_w_1';
      },
      async executeJob() {
        throw new Error('Should never execute paid worker');
      },
      async releaseWorker() {},
      getActiveWorkerCount() {
        return 0;
      },
    };
    platform.resourceManager.registerWorkerAdapter(paidWorker);

    const { job } = platform.resourceManager.submitJob({
      projectId: 'proj_queue',
      jobType: 'transcribe',
      idempotencyKey: 'idem_queue_1',
      requiredCapabilities: ['cpu', 'ffmpeg_sim'],
      stageNames: ['extract_audio'],
    });

    const outcome = await platform.resourceManager.dispatchNextJob();
    assert.equal(outcome.systemState, 'QUEUED_WAITING');
    assert.equal(outcome.job?.id, job.id);
    assert.equal(outcome.job?.state, 'WAITING_FOR_WORKER');
    assert.equal(paidAllocated, false);
    assert.equal(platform.resourceManager.getActiveWorkerCount(), 0);
  });

  it('recovers an interrupted job from latest valid checkpoint without repeating completed stages', async () => {
    let shouldInterrupt = true;
    const executedStages: string[] = [];

    const interruptibleWorker = new SimulatedWorkerAdapter({
      id: 'sim-interruptible',
      capabilities: ['cpu', 'interrupt_test'],
      stageHandler: async (stageName, contract) => {
        executedStages.push(stageName);
        if (shouldInterrupt && stageName === 'transcribe') {
          shouldInterrupt = false;
          return {
            interruptAfterStage: true,
            producedAsset: {
              kind: 'transcript',
              fileName: `${stageName}.json`,
              mimeType: 'application/json',
              content: Buffer.from(JSON.stringify({ stageName, jobId: contract.jobId })),
            },
            cursorPatch: { lastCompleted: stageName },
          };
        }
        return {
          producedAsset: {
            kind: 'intermediate_render',
            fileName: `${stageName}.json`,
            mimeType: 'application/json',
            content: Buffer.from(JSON.stringify({ stageName, jobId: contract.jobId })),
          },
          cursorPatch: { lastCompleted: stageName },
        };
      },
    });
    platform.resourceManager.registerWorkerAdapter(interruptibleWorker);

    const { job } = platform.resourceManager.submitJob({
      projectId: 'proj_rec',
      jobType: 'pipeline_recovery_test',
      idempotencyKey: 'idem_rec_1',
      requiredCapabilities: ['cpu', 'interrupt_test'],
      stageNames: ['extract_audio', 'transcribe', 'segment_scenes'],
    });

    // Run 1: interrupts after `transcribe`
    const run1 = await platform.resourceManager.dispatchNextJob();
    assert.equal(run1.job?.state, 'INTERRUPTED');
    assert.deepEqual(executedStages, ['extract_audio', 'transcribe']);
    assert.equal(platform.resourceManager.getActiveWorkerCount(), 0);

    const checkpoint = platform.resourceManager.checkpointManager.getLatestCheckpoint(job.id);
    assert.ok(checkpoint);
    assert.deepEqual(checkpoint.completedStages, ['extract_audio', 'transcribe']);

    // Run 2: replacement worker resumes from checkpoint and executes ONLY `segment_scenes`
    const run2 = await platform.resourceManager.recoverJob(job.id);
    assert.equal(run2.job?.state, 'COMPLETED');
    assert.deepEqual(executedStages, ['extract_audio', 'transcribe', 'segment_scenes']);
    assert.equal(platform.resourceManager.getActiveWorkerCount(), 0);
    assert.equal(platform.resourceManager.getSystemMode(), 'SLEEP');
  });

  it('verifies Shared Documentation System has all required Phase 1 & Phase 2 files', async () => {
    const docStatus = await verifyDocumentationIndex(process.cwd());
    assert.equal(docStatus.valid, true, `Missing docs: ${docStatus.missingFiles.join(', ')}`);
  });
});
