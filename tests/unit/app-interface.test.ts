import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createAILabPlatform } from '../../src/index.ts';
import { AppInterfaceService } from '../../src/systems/app-interface/index.ts';
import type { AppInterfacePorts } from '../../src/systems/app-interface/index.ts';
import type { ApprovalState } from '../../src/systems/approval-workflow/index.ts';
import type { JobRecord, DispatchOutcome } from '../../src/systems/resource-manager/index.ts';
import type { StyleProfile } from '../../src/systems/style-intelligence/index.ts';
import { APPROVAL_STEPS } from '../../src/systems/approval-workflow/index.ts';
import { SimulatedWorkerAdapter } from '../../src/systems/cloud-workers/index.ts';
import type { AssetRecord } from '../../src/systems/registry/index.ts';

const run = promisify(execFile);
const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const PREVIEW_BYTES = Buffer.from('rendered preview of this job');

/** The one preview the fake job produced. */
const harnessPreview = {
  id: 'preview-1',
  projectId: 'project-1',
  kind: 'preview_video',
  storageRef: 'PREVIEWS/project-1/v1_job-1.mp4',
  mimeType: 'video/mp4',
  contentHash: sha256(PREVIEW_BYTES),
} as AssetRecord;

/** A real platform whose worker produces the given previews from the render stage (no FFmpeg). */
async function exportFixture(t: TestContext, previews: Array<Buffer | undefined> = [PREVIEW_BYTES]) {
  const dataDir = await mkdtemp(join(tmpdir(), 'app-interface-export-'));
  const platform = createAILabPlatform({
    envMap: { AI_LAB_ENV: 'test', AI_LAB_LOG_LEVEL: 'error', AI_LAB_DB_PATH: ':memory:', AI_LAB_DATA_DIR: dataDir, AI_LAB_ASSET_ROOT: join(dataDir, 'assets') },
    includeSimulatedProviders: false,
    logSink: () => {},
  });
  t.after(async () => {
    platform.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  });
  let remaining = [...previews];
  platform.resourceManager.registerWorkerAdapter(new SimulatedWorkerAdapter({
    stageHandler: async (stageName) => {
      const content = stageName === 'apply_style' ? undefined : remaining.shift();
      return content
        ? { producedAsset: { kind: 'preview_video', fileName: `${stageName}.mp4`, mimeType: 'video/mp4', content } }
        : {};
    },
  }));
  const projectId = 'export-project';
  const source = await platform.registry.registerAsset({
    projectId, kind: 'original_video', fileName: 'source.mp4', mimeType: 'video/mp4', content: Buffer.from('source'),
  });
  const { job } = await platform.appInterface.startEditingJob({
    projectId,
    actor: 'editor',
    styleProfileId: 'style-talking-head-yellow-highlight',
    sourceAssetIds: [source.id],
    instruction: 'Make cuts slower',
    idempotencyKey: 'export-project-edit-1',
  });
  assert.equal(job.state, 'AWAITING_APPROVAL');
  // QA of the job's own preview; a job without one gets a source report, which must not count for it.
  const ownPreview = platform.registry.listProjectAssets(projectId, 'preview_video')
    .find((asset) => asset.metadata.jobId === job.id);
  const qa = await platform.qualityAssurance.runQualityAssurance({ projectId, targetAssetId: (ownPreview ?? source).id });
  assert.equal(qa.overallSeverity, 'pass');

  const reviewedApproval = async () => {
    const approval = await platform.appInterface.beginApproval({ projectId, jobId: job.id, actor: 'editor' });
    for (const toStep of APPROVAL_STEPS.slice(1, 6)) {
      assert.ok((await platform.appInterface.transitionApproval({ approvalId: approval.id, toStep, actor: 'editor' })).success);
    }
    return platform.approvals.getApproval(approval.id)!;
  };
  const jobPreviews = () => platform.resourceManager.jobStateManager.getJob(job.id).stages
    .flatMap((stage) => stage.outputAssetIds)
    .map((id) => platform.registry.getAssetById(id));
  return {
    platform,
    projectId,
    jobId: job.id,
    qaId: qa.id,
    assetRoot: join(dataDir, 'assets'),
    reviewedApproval,
    jobPreviews,
    jobState: () => platform.resourceManager.jobStateManager.getJob(job.id).state,
    exports: () => platform.registry.listProjectAssets(projectId, 'final_export'),
    exportFiles: async () => readdir(join(dataDir, 'assets', 'APPLICATIONS/VIDEO-EDITOR/EXPORTS', projectId)).catch(() => []),
  };
}

function harness() {
  const calls: Record<string, unknown> = {};
  const style = { id: 'style-basic', version: 1 } as StyleProfile;
  let approval: ApprovalState | null = null;
  const dispatch: DispatchOutcome = { job: null, selection: null, systemState: 'SLEEP' };
  const ports: AppInterfacePorts = {
    async translateInstruction(input) {
      calls.translation = input;
      if (calls.rejectTranslation) throw new Error('CostGuard denied AI invocation');
      return { patch: {}, appliedRules: ['parsed'], usedAIGateway: true };
    },
    getStyleProfile: () => style,
    listProjectAssets: (projectId, kind) => {
      calls.previewQuery = { projectId, kind };
      return [];
    },
    listQAReports: (projectId) => {
      calls.qaQuery = projectId;
      return [];
    },
    getApproval: (approvalId) => (approval?.id === approvalId ? approval : null),
    getApprovalByJob: (jobId) => (approval?.jobId === jobId ? approval : null),
    async initiateApproval(input) {
      calls.initiate = input;
      approval = { id: 'approval-1', projectId: input.projectId, jobId: input.jobId, status: 'in_progress' } as ApprovalState;
      return approval;
    },
    async transition(input) {
      calls.transition = input;
      if (approval) approval = { ...approval, currentStep: input.toStep } as ApprovalState;
      return { success: true, ...(approval ? { approval } : {}) };
    },
    async finalizeExport(approvalId, actor) {
      calls.signOff = { approvalId, actor };
      if (calls.blockSignOff === true) return { success: false, error: 'QA gate blocked sign-off' };
      if (approval?.currentStep !== 'review_qa_report') {
        return { success: false, error: 'Must be at review_qa_report step' };
      }
      approval = { ...approval, currentStep: 'approve_final_export', status: 'completed' } as ApprovalState;
      return { success: true, approval };
    },
    getJob(jobId) {
      calls.getJob = jobId;
      return {
        id: jobId,
        projectId: 'project-1',
        state: 'AWAITING_APPROVAL',
        stages: [{ stageName: 'render_preview', outputAssetIds: [harnessPreview.id] }],
      } as unknown as JobRecord;
    },
    getAsset: () => harnessPreview,
    readAssetContent: async () => PREVIEW_BYTES,
    async registerAsset(input) {
      calls.export = input;
      return { id: 'export-1' } as AssetRecord;
    },
    completeApprovedJob(jobId) {
      calls.completeJob = jobId;
      return { id: jobId } as JobRecord;
    },
    submitJob(input) {
      calls.job = input;
      return { job: { id: 'job-1' } as JobRecord, deduplicated: false };
    },
    async dispatchJob(jobId, options) {
      calls.dispatchJobId = jobId;
      calls.dispatchOptions = options;
      return dispatch;
    },
  };
  return { service: new AppInterfaceService(ports), calls, style, dispatch };
}

describe('Application Interface System 11', () => {
  it('routes a natural-language command through the gateway-backed style translator', async () => {
    const { service, calls, style } = harness();
    const result = await service.submitInstruction({
      projectId: 'project-1',
      styleProfileId: style.id,
      instruction: 'Use slower cuts and larger captions',
      actor: 'editor',
    });
    assert.equal(result.styleProfile?.id, style.id);
    assert.deepEqual(calls.translation, {
      baseStyleId: style.id,
      instruction: 'Use slower cuts and larger captions',
      useAIGateway: true,
      persistNewVersion: true,
    });
  });

  it('does not fall back around a rejected gateway/cost-guard call', async () => {
    const { service, calls } = harness();
    calls.rejectTranslation = true;
    await assert.rejects(
      service.submitInstruction({ projectId: 'project-1', styleProfileId: 'style-basic', instruction: 'Make cuts slower', actor: 'editor' }),
      /CostGuard denied AI invocation/,
    );
    assert.equal(calls.translation !== undefined, true);
  });

  it('rejects empty editing commands before routing', async () => {
    const { service, calls } = harness();
    await assert.rejects(
      service.submitInstruction({ projectId: 'project-1', styleProfileId: 'style-basic', instruction: '  ', actor: 'editor' }),
      /must not be empty/,
    );
    assert.equal(calls.translation, undefined);
  });

  it('returns previews, QA reports, and current approval state together', () => {
    const { service, calls } = harness();
    const snapshot = service.getReviewSnapshot('project-1');
    assert.deepEqual(snapshot, { projectId: 'project-1', approval: null, previews: [], qaReports: [] });
    assert.deepEqual(calls.previewQuery, { projectId: 'project-1', kind: 'preview_video' });
    assert.equal(calls.qaQuery, 'project-1');
  });

  it('integrates approval initiation, transitions, and explicit final sign-off', async () => {
    const { service, calls } = harness();
    const approval = await service.beginApproval({ projectId: 'project-1', jobId: 'job-1', actor: 'editor', qaErrorPolicy: 'block' });
    assert.equal(approval.id, 'approval-1');
    let currentApproval = approval;
    for (const toStep of APPROVAL_STEPS.slice(1, 6)) {
      const transition = await service.transitionApproval({ approvalId: approval.id, toStep, actor: 'editor' });
      assert.ok(transition.success);
      currentApproval = transition.approval ?? { ...currentApproval, currentStep: toStep };
    }
    assert.equal(currentApproval.currentStep, 'review_qa_report');
    const signOff = await service.signOffExport(approval.id, 'editor', 'job-1');
    assert.equal(signOff.success, true);
    assert.equal(signOff.approval?.status, 'completed');
    assert.deepEqual(calls.initiate, { projectId: 'project-1', jobId: 'job-1', actor: 'editor', qaErrorPolicy: 'block' });
    assert.equal(calls.completeJob, 'job-1');
    assert.deepEqual(calls.transition, { approvalId: approval.id, toStep: 'review_qa_report', actor: 'editor' });
    assert.deepEqual(calls.signOff, { approvalId: approval.id, actor: 'editor' });
    assert.equal(calls.getJob, 'job-1');
  });

  it('surfaces QA-gate denial instead of auto-approving', async () => {
    const { service, calls } = harness();
    calls.blockSignOff = true;
    const approval = await service.beginApproval({ projectId: 'project-1', jobId: 'job-1', actor: 'editor' });
    for (const toStep of APPROVAL_STEPS.slice(1, 6)) {
      await service.transitionApproval({ approvalId: approval.id, toStep, actor: 'editor' });
    }
    const result = await service.signOffExport(approval.id, 'editor', 'job-1');
    assert.equal(result.success, false);
    assert.equal(result.error, 'QA gate blocked sign-off');
    assert.deepEqual(calls.signOff, { approvalId: approval.id, actor: 'editor' });
    assert.equal(calls.completeJob, undefined);
  });

  it('connects the real gateway, QA, approval, registry, Resource Manager, and CostGuard systems offline', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'app-interface-system11-'));
    let platform: ReturnType<typeof createAILabPlatform> | undefined;
    const previousCwd = process.cwd();
    try {
      // The renderer writes to ./outputs, so run from the temporary directory.
      process.chdir(dataDir);
      const clip = join(dataDir, 'clip.mp4');
      await run('ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip,
      ]);
      platform = createAILabPlatform({
        envMap: {
          AI_LAB_ENV: 'test',
          AI_LAB_LOG_LEVEL: 'error',
          AI_LAB_DB_PATH: ':memory:',
          AI_LAB_DATA_DIR: dataDir,
          AI_LAB_ASSET_ROOT: join(dataDir, 'assets'),
          AI_LAB_AI_PROVIDER: 'mock',
          AI_LAB_ALLOW_PAID_SERVICES: 'false',
          AI_LAB_ALLOW_UNKNOWN_COST: 'false',
        },
        includeSimulatedProviders: true,
        logSink: () => {},
      });
      platform.simulatedWorker!.enableFFmpegRendering();
      const source = await platform.registry.registerAsset({
        projectId: 'integrated-project',
        kind: 'original_video',
        fileName: 'source.mp4',
        mimeType: 'video/mp4',
        content: await readFile(clip),
      });
      const preview = await platform.registry.registerAsset({
        projectId: 'integrated-project',
        kind: 'preview_video',
        fileName: 'preview.mp4',
        mimeType: 'video/mp4',
        parentAssetId: source.id,
        content: Buffer.from('simulated preview'),
      });
      const style = platform.styleIntelligence.getProfile('style-talking-head-yellow-highlight');
      const instruction = await platform.appInterface.submitInstruction({
        projectId: 'integrated-project',
        styleProfileId: style.id,
        instruction: 'Use slower cuts and softer zooms',
        actor: 'editor',
      });
      assert.equal(instruction.style.usedAIGateway, true);
      assert.ok(platform.mockAIProvider && platform.mockAIProvider.callCount > 0);
      assert.equal(platform.config.costPolicy.allowPaidServices, false);
      assert.equal(platform.costGuard.evaluate({
        providerId: 'test-paid-provider',
        operation: 'test.zero-spend',
        costTier: 'paid',
      }).allowed, false);

      const started = await platform.appInterface.startEditingJob({
        projectId: 'integrated-project',
        actor: 'editor',
        styleProfileId: instruction.styleProfile?.id ?? style.id,
        sourceAssetIds: [source.id],
        instruction: 'Use slower cuts and softer zooms, fade in',
        idempotencyKey: 'integrated-project-edit-1',
      });
      assert.equal(started.job.state, 'AWAITING_APPROVAL');
      assert.equal(started.dispatch.selection?.selected?.descriptor.costTier, 'free');
      assert.equal(platform.resourceManager.getSystemMode(), 'SLEEP');

      const output = platform.registry.listProjectAssets('integrated-project', 'preview_video')
        .find((asset) => asset.metadata.jobId === started.job.id);
      assert.ok(output);
      const qa = await platform.qualityAssurance.runQualityAssurance({
        projectId: 'integrated-project',
        targetAssetId: output.id,
      });
      assert.equal(qa.overallSeverity, 'pass');

      const snapshot = platform.appInterface.getReviewSnapshot('integrated-project');
      assert.equal(snapshot.previews.some((asset) => asset.id === preview.id), true);
      assert.equal(snapshot.qaReports.some((report) => report.id === qa.id), true);

      let approval = await platform.appInterface.beginApproval({
        projectId: 'integrated-project',
        jobId: started.job.id,
        actor: 'editor',
        qaErrorPolicy: 'block',
      });
      for (const toStep of APPROVAL_STEPS.slice(1, 6)) {
        const transition = await platform.appInterface.transitionApproval({
          approvalId: approval.id,
          toStep,
          actor: 'editor',
        });
        assert.ok(transition.success, transition.error);
        approval = transition.approval!;
      }
      assert.equal(approval.currentStep, 'review_qa_report');
      assert.equal(platform.resourceManager.jobStateManager.getJob(started.job.id).state, 'AWAITING_APPROVAL');

      platform.db.prepare('UPDATE quality_reports SET overall_severity = ?, summary_json = ? WHERE id = ?')
        .run('error', JSON.stringify({ errors: 1, warnings: 0, passed: 0 }), qa.id);
      const blockedSignOff = await platform.appInterface.signOffExport(approval.id, 'reviewer', started.job.id);
      assert.equal(blockedSignOff.success, false);
      assert.equal(platform.resourceManager.jobStateManager.getJob(started.job.id).state, 'AWAITING_APPROVAL');

      platform.db.prepare('UPDATE quality_reports SET overall_severity = ?, summary_json = ? WHERE id = ?')
        .run('warning', JSON.stringify({ errors: 0, warnings: 3, passed: 5 }), qa.id);
      const signOff = await platform.appInterface.signOffExport(
        approval.id,
        'reviewer',
        started.job.id,
        { allowQAWarnings: true },
      );
      assert.ok(signOff.success, signOff.error);
      assert.equal(signOff.transition?.metadata?.warningsReviewed, true);
      assert.equal(signOff.approval?.status, 'completed');
      assert.equal(platform.resourceManager.jobStateManager.getJob(started.job.id).state, 'COMPLETED');
      assert.equal(platform.resourceManager.getSystemMode(), 'SLEEP');
      const rendered = await readFile(join(dataDir, 'outputs', `${started.job.id}.mp4`));
      assert.deepEqual(await platform.registry.readAssetContent(signOff.exportAsset!.id), rendered);
    } finally {
      process.chdir(previousCwd);
      platform?.shutdown();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('exports a byte copy of this job\'s preview only after explicit sign-off', async (t) => {
    const f = await exportFixture(t);
    const [preview] = f.jobPreviews();
    // A newer preview in the same project that this job did not produce.
    await f.platform.registry.registerAsset({
      projectId: f.projectId, kind: 'preview_video', fileName: 'other.mp4', mimeType: 'video/mp4', content: Buffer.from('another job'),
    });
    const approval = await f.reviewedApproval();
    assert.deepEqual(f.exports(), []);

    const result = await f.platform.appInterface.signOffExport(approval.id, 'reviewer', f.jobId);

    assert.ok(result.success, result.error);
    assert.equal(f.exports().length, 1);
    assert.deepEqual(result.exportAsset, f.exports()[0]);
    assert.equal(result.exportAsset?.parentAssetId, preview!.id);
    assert.equal(result.exportAsset?.contentHash, preview!.contentHash);
    assert.deepEqual(await f.platform.registry.readAssetContent(result.exportAsset!.id), PREVIEW_BYTES);
    assert.equal(f.jobState(), 'COMPLETED');
  });

  it('creates no export when sign-off is refused', async (t) => {
    const f = await exportFixture(t);
    const early = await f.platform.appInterface.beginApproval({ projectId: f.projectId, jobId: f.jobId, actor: 'editor' });
    const refuse = async (approvalId: string, jobId = f.jobId) => {
      const result = await f.platform.appInterface.signOffExport(approvalId, 'reviewer', jobId);
      assert.equal(result.success, false);
      assert.equal(result.exportAsset, undefined);
      assert.deepEqual(f.exports(), []);
      assert.deepEqual(await f.exportFiles(), []);
    };
    await refuse(early.id); // approval not yet at review_qa_report
    const approval = await f.reviewedApproval();
    const setQA = (severity: string, errors: number, warnings: number) => f.platform.db
      .prepare('UPDATE quality_reports SET overall_severity = ?, summary_json = ? WHERE id = ?')
      .run(severity, JSON.stringify({ errors, warnings, passed: 5 }), f.qaId);
    setQA('error', 1, 0);
    await refuse(approval.id);
    setQA('warning', 0, 2);
    await refuse(approval.id); // warnings not reviewed
    setQA('pass', 0, 0);
    await refuse('approval-of-something-else');
    assert.equal(f.jobState(), 'AWAITING_APPROVAL');
    f.platform.resourceManager.jobStateManager.transition(f.jobId, 'CANCELLED');
    await refuse(approval.id);
  });

  const unusable: Array<{ name: string; previews?: Buffer[]; damage?: (path: string) => Promise<void>; recordedHash?: string }> = [
    { name: 'no rendered preview', previews: [] },
    // The recorded hash matches the empty file, so only the emptiness check can refuse it.
    { name: 'an empty preview', damage: (path) => writeFile(path, ''), recordedHash: sha256(Buffer.alloc(0)) },
    { name: 'two previews', previews: [PREVIEW_BYTES, Buffer.from('second')] },
    { name: 'a missing preview file', damage: (path) => rm(path) },
    { name: 'a preview that does not match its hash', damage: (path) => writeFile(path, 'tampered') },
  ];
  for (const { name, previews, damage, recordedHash } of unusable) {
    it(`refuses sign-off before finalising approval when the job has ${name}`, async (t) => {
      const f = await exportFixture(t, previews);
      const approval = await f.reviewedApproval();
      if (damage) await damage(join(f.assetRoot, f.jobPreviews()[0]!.storageRef));
      if (recordedHash) {
        f.platform.db.prepare('UPDATE assets SET content_hash = ? WHERE id = ?').run(recordedHash, f.jobPreviews()[0]!.id);
      }

      const result = await f.platform.appInterface.signOffExport(approval.id, 'reviewer', f.jobId);

      assert.equal(result.success, false);
      assert.match(result.error ?? '', /preview/i);
      assert.deepEqual(f.platform.approvals.getApproval(approval.id), approval);
      assert.equal(f.jobState(), 'AWAITING_APPROVAL');
      assert.deepEqual(f.exports(), []);
    });
  }

  it('never lets a new job inherit the approval abandoned by another job', async (t) => {
    const f = await exportFixture(t, [PREVIEW_BYTES, PREVIEW_BYTES]);
    const abandoned = await f.reviewedApproval();
    assert.equal(abandoned.currentStep, 'review_qa_report');
    const [source] = f.platform.registry.listProjectAssets(f.projectId, 'original_video');
    const { job } = await f.platform.appInterface.startEditingJob({
      projectId: f.projectId,
      actor: 'editor',
      styleProfileId: 'style-talking-head-yellow-highlight',
      sourceAssetIds: [source!.id],
      instruction: 'Make cuts faster',
      idempotencyKey: 'export-project-edit-2',
    });
    assert.equal(job.state, 'AWAITING_APPROVAL');

    const refused = await f.platform.appInterface.signOffExport(abandoned.id, 'reviewer', job.id);
    assert.equal(refused.success, false);
    assert.match(refused.error ?? '', /does not match job/);
    assert.deepEqual(f.platform.approvals.getApproval(abandoned.id), abandoned);
    assert.deepEqual(f.exports(), []);
    assert.equal(f.platform.resourceManager.jobStateManager.getJob(job.id).state, 'AWAITING_APPROVAL');

    const fresh = await f.platform.appInterface.beginApproval({ projectId: f.projectId, jobId: job.id, actor: 'editor' });
    assert.notEqual(fresh.id, abandoned.id);
    assert.equal(fresh.jobId, job.id);
    assert.equal(fresh.currentStep, 'review_editing_plan');
    // Each job still resumes its own unfinished approval.
    assert.equal((await f.platform.appInterface.beginApproval({ projectId: f.projectId, jobId: f.jobId, actor: 'editor' })).id, abandoned.id);
    assert.equal((await f.platform.appInterface.beginApproval({ projectId: f.projectId, jobId: job.id, actor: 'editor' })).id, fresh.id);
    assert.equal(f.platform.appInterface.getReviewSnapshot(f.projectId, job.id).approval?.id, fresh.id);
    assert.equal(f.platform.appInterface.getReviewSnapshot(f.projectId, f.jobId).approval?.id, abandoned.id);
    assert.equal(f.platform.appInterface.getReviewSnapshot(f.projectId).approval, null);
    assert.equal(f.platform.appInterface.getReviewSnapshot('another-project', job.id).approval, null);
  });

  it('gates and reviews each job on the QA report of its own preview only', async (t) => {
    // One preview per job: each job's second producing stage yields nothing.
    const f = await exportFixture(t, [PREVIEW_BYTES, undefined, PREVIEW_BYTES]);
    const [source] = f.platform.registry.listProjectAssets(f.projectId, 'original_video');
    const { job } = await f.platform.appInterface.startEditingJob({
      projectId: f.projectId,
      actor: 'editor',
      styleProfileId: 'style-talking-head-yellow-highlight',
      sourceAssetIds: [source!.id],
      instruction: 'Make cuts faster',
      idempotencyKey: 'export-project-edit-2',
    });
    const other = f.platform.registry.listProjectAssets(f.projectId, 'preview_video')
      .find((asset) => asset.metadata.jobId === job.id)!;
    const otherQA = await f.platform.qualityAssurance.runQualityAssurance({ projectId: f.projectId, targetAssetId: other.id });
    const setQA = (id: string, errors: number, createdAt: string) => f.platform.db
      .prepare('UPDATE quality_reports SET overall_severity = ?, summary_json = ?, created_at = ? WHERE id = ?')
      .run(errors > 0 ? 'error' : 'pass', JSON.stringify({ errors, warnings: 0, passed: 5 }), createdAt, id);
    const approval = await f.reviewedApproval();
    const ids = (jobId?: string) => f.platform.appInterface.getReviewSnapshot(f.projectId, jobId).qaReports.map((report) => report.id);

    // This job has errors; the other job's clean report is newer.
    setQA(f.qaId, 1, '2030-01-01T00:00:00.000Z');
    setQA(otherQA.id, 0, '2030-01-02T00:00:00.000Z');
    assert.deepEqual(ids(f.jobId), [f.qaId]);
    assert.deepEqual(ids(job.id), [otherQA.id]);
    assert.deepEqual(ids(), [otherQA.id, f.qaId]);
    const refused = await f.platform.appInterface.signOffExport(approval.id, 'reviewer', f.jobId);
    assert.equal(refused.success, false);
    assert.match(refused.error ?? '', /QA report has 1 error/);
    assert.deepEqual(f.exports(), []);

    // This job is clean; the other job's newer report has errors.
    setQA(f.qaId, 0, '2030-01-01T00:00:00.000Z');
    setQA(otherQA.id, 1, '2030-01-02T00:00:00.000Z');
    const result = await f.platform.appInterface.signOffExport(approval.id, 'reviewer', f.jobId);
    assert.ok(result.success, result.error);
  });

  it('refuses to sign off an approval that has no job id', async (t) => {
    const f = await exportFixture(t);
    const unbound = await f.platform.approvals.initiateApproval({ projectId: f.projectId, actor: 'editor' });
    for (const toStep of APPROVAL_STEPS.slice(1, 6)) {
      assert.ok((await f.platform.appInterface.transitionApproval({ approvalId: unbound.id, toStep, actor: 'editor' })).success);
    }
    const before = f.platform.approvals.getApproval(unbound.id);

    const result = await f.platform.appInterface.signOffExport(unbound.id, 'reviewer', f.jobId);

    assert.equal(result.success, false);
    assert.match(result.error ?? '', /does not match job/);
    assert.deepEqual(f.platform.approvals.getApproval(unbound.id), before);
    assert.deepEqual(f.exports(), []);
    assert.equal(f.jobState(), 'AWAITING_APPROVAL');
  });

  it('refuses to begin an approval without a job of that project', async (t) => {
    const f = await exportFixture(t);
    const begin = (projectId: string, jobId: string) => f.platform.appInterface.beginApproval({ projectId, jobId, actor: 'editor' });
    await assert.rejects(begin(f.projectId, ''), /job id is required/i);
    await assert.rejects(begin(f.projectId, 'job-unknown'));
    await assert.rejects(begin('another-project', f.jobId), /does not belong/);
    assert.deepEqual(f.platform.approvals.getApprovalHistory(f.projectId), []);
    assert.deepEqual(f.platform.approvals.getApprovalHistory('another-project'), []);
  });

  it('reports a failed export write, keeps the job open, and needs a fresh approval to retry', async (t) => {
    const f = await exportFixture(t);
    const first = await f.reviewedApproval();
    const put = f.platform.storage.put.bind(f.platform.storage);
    // Fails after bytes reach disk, as a partial write would.
    f.platform.storage.put = async (key, data) => {
      await put(key, data);
      throw new Error('disk full');
    };

    const failed = await f.platform.appInterface.signOffExport(first.id, 'reviewer', f.jobId);

    assert.equal(failed.success, false);
    assert.match(failed.error ?? '', /disk full/);
    assert.equal(failed.exportAsset, undefined);
    assert.equal(f.jobState(), 'AWAITING_APPROVAL');
    assert.deepEqual(f.exports(), []);
    assert.deepEqual(await f.exportFiles(), []);
    // The approval was already finalised and cannot be reused.
    assert.equal(f.platform.approvals.getApproval(first.id)?.status, 'completed');
    f.platform.storage.put = put;
    assert.equal((await f.platform.appInterface.signOffExport(first.id, 'reviewer', f.jobId)).success, false);
    assert.deepEqual(f.exports(), []);

    const second = await f.reviewedApproval();
    assert.notEqual(second.id, first.id);
    const retried = await f.platform.appInterface.signOffExport(second.id, 'reviewer', f.jobId);
    assert.ok(retried.success, retried.error);
    assert.equal(f.exports().length, 1);
    assert.equal(f.jobState(), 'COMPLETED');
  });

  it('leaves no export file behind when the export cannot be recorded', async (t) => {
    const f = await exportFixture(t);
    const approval = await f.reviewedApproval();
    f.platform.db.exec(`CREATE TRIGGER reject_export BEFORE INSERT ON assets WHEN NEW.kind = 'final_export'
      BEGIN SELECT RAISE(ABORT, 'registry unavailable'); END`);

    const result = await f.platform.appInterface.signOffExport(approval.id, 'reviewer', f.jobId);

    assert.equal(result.success, false);
    assert.equal(f.jobState(), 'AWAITING_APPROVAL');
    assert.deepEqual(await f.exportFiles(), []);
  });

  it('refuses to overwrite an existing export file', async (t) => {
    const f = await exportFixture(t);
    const input = {
      projectId: f.projectId, kind: 'final_export' as const, fileName: 'out.mp4', mimeType: 'video/mp4',
      storageRef: 'APPLICATIONS/VIDEO-EDITOR/EXPORTS/fixed.mp4',
    };
    await f.platform.registry.registerAsset({ ...input, content: Buffer.from('first') });
    await assert.rejects(f.platform.registry.registerAsset({ ...input, content: Buffer.from('second') }), /overwrite/);
    assert.equal(await readFile(join(f.assetRoot, input.storageRef), 'utf8'), 'first');
  });

  it('submits and dispatches an editing job in approval-required, zero-token mode', async () => {
    const { service, calls, dispatch, style } = harness();
    const result = await service.startEditingJob({
      projectId: 'project-1',
      actor: 'editor',
      styleProfileId: style.id,
      sourceAssetIds: ['asset-1'],
      instruction: 'Make cuts slower',
      idempotencyKey: 'project-1-edit-1',
    });
    assert.equal(result.job.id, 'job-1');
    assert.equal(result.dispatch, dispatch);
    assert.equal(result.deduplicated, false);
    assert.equal(calls.dispatchJobId, 'job-1');
    assert.deepEqual(calls.job, {
      projectId: 'project-1',
      jobType: 'conversational_video_edit',
      idempotencyKey: 'project-1-edit-1',
      requiredCapabilities: ['cpu'],
      stageNames: ['apply_style', 'render_preview', 'quality_assurance'],
      payload: {
        instruction: 'Make cuts slower',
        requestedBy: 'editor',
        styleProfileId: style.id,
        styleProfileVersion: style.version,
        inputAssetIds: ['asset-1'],
      },
    });
    assert.deepEqual(calls.dispatchOptions, { requireHumanApprovalOnSuccess: true });
    assert.equal('approvalToken' in (calls.dispatchOptions as object), false);
  });
});
