import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAILabPlatform } from '../../src/index.ts';
import { AppInterfaceService } from '../../src/systems/app-interface/index.ts';
import type { AppInterfacePorts } from '../../src/systems/app-interface/index.ts';
import type { ApprovalState } from '../../src/systems/approval-workflow/index.ts';
import type { JobRecord, DispatchOutcome } from '../../src/systems/resource-manager/index.ts';
import type { StyleProfile } from '../../src/systems/style-intelligence/index.ts';
import { APPROVAL_STEPS } from '../../src/systems/approval-workflow/index.ts';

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
    getApprovalByProject: () => approval,
    async initiateApproval(input) {
      calls.initiate = input;
      approval = { id: 'approval-1', projectId: input.projectId, status: 'in_progress' } as ApprovalState;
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
      return { id: jobId, projectId: 'project-1', state: 'AWAITING_APPROVAL' } as JobRecord;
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
    const approval = await service.beginApproval({ projectId: 'project-1', actor: 'editor', qaErrorPolicy: 'block' });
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
    assert.deepEqual(calls.initiate, { projectId: 'project-1', actor: 'editor', qaErrorPolicy: 'block' });
    assert.equal(calls.completeJob, 'job-1');
    assert.deepEqual(calls.transition, { approvalId: approval.id, toStep: 'review_qa_report', actor: 'editor' });
    assert.deepEqual(calls.signOff, { approvalId: approval.id, actor: 'editor' });
    assert.equal(calls.getJob, 'job-1');
  });

  it('surfaces QA-gate denial instead of auto-approving', async () => {
    const { service, calls } = harness();
    calls.blockSignOff = true;
    const approval = await service.beginApproval({ projectId: 'project-1', actor: 'editor' });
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
    try {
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
      const source = await platform.registry.registerAsset({
        projectId: 'integrated-project',
        kind: 'original_video',
        fileName: 'source.mp4',
        mimeType: 'video/mp4',
        content: Buffer.from('simulated source video'),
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
        instruction: 'Use slower cuts and softer zooms',
        idempotencyKey: 'integrated-project-edit-1',
      });
      assert.equal(started.job.state, 'AWAITING_APPROVAL');
      assert.equal(started.dispatch.selection?.selected?.descriptor.costTier, 'free');
      assert.equal(platform.resourceManager.getSystemMode(), 'SLEEP');

      const output = platform.registry.listProjectAssets('integrated-project', 'intermediate_render')[0];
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
    } finally {
      platform?.shutdown();
      await rm(dataDir, { recursive: true, force: true });
    }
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
