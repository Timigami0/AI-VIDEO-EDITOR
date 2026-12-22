import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { StructuredLogger } from '../../src/core/logging/logger.ts';
import { openDatabase } from '../../src/core/persistence/database.ts';
import { AuditLogStore } from '../../src/core/security/audit-log.ts';
import { LocalAssetStore } from '../../src/systems/registry/storage-port.ts';
import { AssetAndModelRegistry } from '../../src/systems/registry/asset-model-registry.ts';
import {
  ApprovalWorkflowService,
  SimulatedApprovalAdapter,
  type ApprovalWorkflowPorts,
  DEFAULT_APPROVAL_CONFIG,
  APPROVAL_STEPS,
  STEP_ORDER,
  VALID_TRANSITIONS,
  createInitialStepState,
} from '../../src/systems/approval-workflow/index.ts';
import type { InitiateApprovalInput } from '../../src/systems/approval-workflow/contracts.ts';

describe('Approval Workflow System', () => {
  let db: DatabaseSync;
  let auditLog: AuditLogStore;
  let storage: LocalAssetStore;
  let registry: AssetAndModelRegistry;
  let approvalService: ApprovalWorkflowService;
  const silentLogger = new StructuredLogger('error', () => {});
  let tmpDir: string;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    auditLog = new AuditLogStore(db);
    tmpDir = '/tmp/ai-lab-approval-test';
    storage = new LocalAssetStore(tmpDir);
    registry = new AssetAndModelRegistry(db, storage, auditLog);
    approvalService = new ApprovalWorkflowService({
      db,
      registry,
      auditLog,
      logger: silentLogger,
    });
  });

  afterEach(() => {
    db.close();
  });

  function createTestApprovalService(overrides?: Partial<ApprovalWorkflowPorts>): ApprovalWorkflowService {
    const mockPorts: ApprovalWorkflowPorts = {
      getQAReport: overrides?.getQAReport ?? new SimulatedApprovalAdapter().getQAReport,
    };
    return new ApprovalWorkflowService({
      db,
      registry,
      auditLog,
      ports: mockPorts,
      logger: silentLogger,
    });
  }

  function seedQAReport(projectId: string, severity: 'pass' | 'warning' | 'error', summary: { errors: number; warnings: number; passed: number }): void {
    db.exec(`CREATE TABLE IF NOT EXISTS quality_reports (
      id TEXT PRIMARY KEY,
      schema_version TEXT NOT NULL,
      project_id TEXT NOT NULL,
      target_asset_id TEXT NOT NULL,
      target_asset_kind TEXT NOT NULL,
      overall_severity TEXT NOT NULL,
      checks_json TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
    db.prepare(`INSERT INTO quality_reports (
      id, schema_version, project_id, target_asset_id, target_asset_kind,
      overall_severity, checks_json, summary_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(`qa-${projectId}`, '1', projectId, 'asset-test', 'video', severity, '[]', JSON.stringify(summary), new Date().toISOString());
  }

  async function initiateTestApproval(
    service: ApprovalWorkflowService = approvalService,
    overrides: Partial<{
      projectId: string;
      qaErrorPolicy: string;
      actor: string;
      initialComment: string;
    }> = {},
  ) {
    const input: Record<string, unknown> = {
      projectId: overrides.projectId ?? 'test-project',
      actor: overrides.actor ?? 'test-user',
    };
    if (overrides.qaErrorPolicy !== undefined) input.qaErrorPolicy = overrides.qaErrorPolicy;
    if (overrides.initialComment !== undefined) input.initialComment = overrides.initialComment;

    return service.initiateApproval(input as unknown as InitiateApprovalInput);
  }

  describe('Initialization', () => {
    it('creates approval with correct initial state', async () => {
      const approval = await initiateTestApproval(approvalService);

      assert.equal(approval.currentStep, 'review_editing_plan');
      assert.equal(approval.status, 'in_progress');
      assert.equal(approval.projectId, 'test-project');
      assert.equal(approval.qaErrorPolicy, 'block');
      assert.ok(approval.id.startsWith('appr_'));
      assert.ok(approval.createdAt);
      assert.ok(approval.updatedAt);

      const steps = approval.steps;
      assert.equal(steps.review_editing_plan.status, 'in_progress');
      assert.equal(steps.review_editing_plan.actor, 'test-user');
      assert.equal(steps.select_style.status, 'pending');
      assert.equal(steps.inspect_preview.status, 'pending');
      assert.equal(steps.provide_feedback.status, 'pending');
      assert.equal(steps.request_revisions.status, 'pending');
      assert.equal(steps.review_qa_report.status, 'pending');
      assert.equal(steps.approve_final_export.status, 'pending');
    });

    it('persists approval to database', async () => {
      const approval = await initiateTestApproval(approvalService);

      const stored = approvalService.getApproval(approval.id);
      assert.ok(stored);
      assert.equal(stored?.id, approval.id);
      assert.equal(stored?.currentStep, 'review_editing_plan');
    });

    it('records initial transition in audit log', async () => {
      const approval = await initiateTestApproval(approvalService, { actor: 'user-123' });

      const transitions = approvalService.listTransitions(approval.id);
      assert.equal(transitions.length, 1);
      assert.equal(transitions[0]?.fromStep, 'start');
      assert.equal(transitions[0]?.toStep, 'review_editing_plan');
      assert.equal(transitions[0]?.actor, 'user-123');

      const auditEntries = auditLog.listRecent(10);
      const approvalEntry = auditEntries.find((e) => e.category === 'approval' && e.action === 'initiate_approval');
      assert.ok(approvalEntry);
      assert.equal(approvalEntry?.actor, 'user-123');
      assert.equal(approvalEntry?.outcome, 'allowed');
    });

    it('uses default qaErrorPolicy when not specified', async () => {
      const approval = await initiateTestApproval(approvalService);
      assert.equal(approval.qaErrorPolicy, DEFAULT_APPROVAL_CONFIG.qaErrorPolicy);
    });

    it('accepts custom qaErrorPolicy', async () => {
      const approval = await initiateTestApproval(approvalService, { qaErrorPolicy: 'flag' });
      assert.equal(approval.qaErrorPolicy, 'flag');
    });
  });

  describe('Valid Step Transitions', () => {
    it('progresses through all 7 steps in order', async () => {
      const approval = await initiateTestApproval(approvalService, { qaErrorPolicy: 'ignore' });
      let currentApproval = approval;

      for (const step of APPROVAL_STEPS.slice(1)) {
        const result = await approvalService.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });

        assert.ok(result.success, `Transition to ${step} should succeed: ${result.error}`);
        assert.equal(result.approval?.currentStep, step);
        assert.ok(result.approval);
        currentApproval = result.approval;
      }

      assert.equal(currentApproval.currentStep, 'approve_final_export');
      assert.equal(currentApproval.status, 'completed');
    });

    it('allows forward transitions only to valid next steps', async () => {
      const approval = await initiateTestApproval(approvalService);
      const result = await approvalService.transition({
        approvalId: approval.id,
        toStep: 'select_style',
        actor: 'test-user',
      });

      assert.ok(result.success);
      assert.equal(result.approval?.currentStep, 'select_style');
    });

    it('blocks backward transitions while the current step is in progress', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      // Complete first step
      let result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'select_style',
        actor: 'test-user',
      });
      assert.ok(result.success);
      assert.equal(result.approval?.currentStep, 'select_style');
      currentApproval = result.approval!;

      // Go back to review_editing_plan
      result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'review_editing_plan',
        actor: 'test-user',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /Cannot go back/);
    });

    it('blocks returning to review_editing_plan while select_style is in progress', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      // Complete review_editing_plan
      let result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'select_style',
        actor: 'test-user',
      });
      assert.ok(result.success);
      assert.equal(result.approval?.currentStep, 'select_style');
      currentApproval = result.approval!;

      // Go back to review_editing_plan
      result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'review_editing_plan',
        actor: 'test-user',
      });
      assert.ok(!result.success);
      assert.match(result.error ?? '', /Cannot go back/);
      assert.equal(approvalService.getApproval(approval.id)?.currentStep, 'select_style');
    });

    it('records each transition in history', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'select_style',
        actor: 'user-1',
      });
      await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'inspect_preview',
        actor: 'user-2',
      });

      const transitions = approvalService.listTransitions(approval.id);
      assert.equal(transitions.length, 3); // initial + 2 transitions
      assert.equal(transitions[0]?.toStep, 'inspect_preview');
      assert.equal(transitions[0]?.actor, 'user-2');
      assert.equal(transitions[1]?.toStep, 'select_style');
      assert.equal(transitions[1]?.actor, 'user-1');
      assert.equal(transitions[2]?.toStep, 'review_editing_plan');
      assert.equal(transitions[2]?.actor, 'test-user');
    });
  });

  describe('Invalid Transitions', () => {
    it('blocks transition to same step', async () => {
      const approval = await initiateTestApproval(approvalService);

      const result = await approvalService.transition({
        approvalId: approval.id,
        toStep: 'review_editing_plan',
        actor: 'test-user',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /Cannot transition to same step/);
    });

    it('blocks skipping steps forward', async () => {
      const approval = await initiateTestApproval(approvalService);

      const result = await approvalService.transition({
        approvalId: approval.id,
        toStep: 'inspect_preview',
        actor: 'test-user',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /Invalid transition/);
    });

    it('blocks skipping forward from select_style', async () => {
      const approval = await initiateTestApproval(approvalService);
      const firstTransition = await approvalService.transition({
        approvalId: approval.id,
        toStep: 'select_style',
        actor: 'test-user',
      });
      assert.equal(firstTransition.approval?.currentStep, 'select_style');
      assert.ok(firstTransition.approval);

      const result = await approvalService.transition({
        approvalId: approval.id,
        toStep: 'review_qa_report',
        actor: 'test-user',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /Invalid transition/);
    });

    it('blocks backward transition when current step not completed', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      // Go to select_style (review_editing_plan becomes completed)
      let result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'select_style',
        actor: 'test-user',
      });
      currentApproval = result.approval!;

      // Go to inspect_preview
      result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'inspect_preview',
        actor: 'test-user',
      });
      currentApproval = result.approval!;

      // The current inspect_preview step is still in progress, so backward movement is blocked.
      result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'review_editing_plan',
        actor: 'test-user',
      });
      assert.ok(!result.success);
      assert.match(result.error ?? '', /Invalid transition/);
    });

    it('blocks transition to non-existent step', async () => {
      const approval = await initiateTestApproval(approvalService);

      const result = await approvalService.transition({
        approvalId: approval.id,
        toStep: 'invalid_step' as any,
        actor: 'test-user',
      });

      assert.ok(!result.success);
    });

    it('returns error for non-existent approval', async () => {
      const result = await approvalService.transition({
        approvalId: 'appr_nonexistent',
        toStep: 'select_style',
        actor: 'test-user',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /Approval not found/);
    });
  });

  describe('Revision Loops', () => {
    it('allows requesting revision from later step to earlier step', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      // Progress to provide_feedback
      for (const step of APPROVAL_STEPS.slice(1, 4)) {
        const result = await approvalService.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      // Request revision back to inspect_preview
      const result = await approvalService.requestRevision({
        approvalId: currentApproval.id,
        actor: 'reviewer',
        fromStep: 'provide_feedback',
        toStep: 'inspect_preview',
        comment: 'Need to adjust timing',
      });

      assert.ok(result.success);
      assert.equal(result.approval?.currentStep, 'inspect_preview');
      assert.equal(result.approval?.steps.provide_feedback.status, 'revision_requested');
      assert.equal(result.approval?.steps.provide_feedback.revisionCount, 1);
      assert.equal(result.approval?.steps.inspect_preview.status, 'in_progress');
    });

    it('increments revision count on each revision request', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      // Progress to request_revisions
      for (const step of APPROVAL_STEPS.slice(1, 5)) {
        const result = await approvalService.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      // First revision
      let result = await approvalService.requestRevision({
        approvalId: currentApproval.id,
        actor: 'reviewer',
        fromStep: 'request_revisions',
        toStep: 'provide_feedback',
        comment: 'First revision',
      });
      currentApproval = result.approval!;
      assert.equal(currentApproval.steps.request_revisions.revisionCount, 1);

      // Progress forward again
      result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'request_revisions',
        actor: 'test-user',
      });
      currentApproval = result.approval!;

      // Second revision
      result = await approvalService.requestRevision({
        approvalId: currentApproval.id,
        actor: 'reviewer',
        fromStep: 'request_revisions',
        toStep: 'provide_feedback',
        comment: 'Second revision',
      });
      currentApproval = result.approval!;
      assert.equal(currentApproval.steps.request_revisions.revisionCount, 2);
    });

    it('blocks revision to same or later step', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'select_style',
        actor: 'test-user',
      });
      currentApproval = (await approvalService.getApproval(approval.id))!;

      const result = await approvalService.requestRevision({
        approvalId: currentApproval.id,
        actor: 'reviewer',
        fromStep: 'select_style',
        toStep: 'inspect_preview', // Later step - invalid
        comment: 'Invalid revision',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /Revision must go back/);
    });

    it('blocks revision from invalid fromStep', async () => {
      const approval = await initiateTestApproval(approvalService);

      const result = await approvalService.requestRevision({
        approvalId: approval.id,
        actor: 'reviewer',
        fromStep: 'review_editing_plan',
        toStep: 'select_style', // Not a revision (going forward)
        comment: 'Invalid',
      });

      assert.ok(!result.success);
    });
  });

  describe('QA Gate Checks', () => {
    it('blocks final approval when QA has errors and policy is block', async () => {
      const qaAdapter = new SimulatedApprovalAdapter();
      qaAdapter.getQAReport = async () => ({
        overallSeverity: 'error',
        summary: { errors: 2, warnings: 0, passed: 5 },
      });

      const service = createTestApprovalService({ getQAReport: qaAdapter.getQAReport });
      const approval = await initiateTestApproval(service, {
        projectId: 'qa-test-project',
        qaErrorPolicy: 'block',
        actor: 'test-user',
      });

      seedQAReport('qa-test-project', 'error', { errors: 2, warnings: 0, passed: 5 });

      // Progress to review_qa_report
      let currentApproval = approval;
      for (const step of APPROVAL_STEPS.slice(1, 6)) {
        const result = await service.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      // Try to approve final export - should be blocked
      const result = await service.transition({
        approvalId: currentApproval.id,
        toStep: 'approve_final_export',
        actor: 'test-user',
        allowQAWarnings: true,
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /QA report has 2 error/);
    });

    it('allows final approval when QA has errors but policy is flag', async () => {
      const qaAdapter = new SimulatedApprovalAdapter();
      qaAdapter.getQAReport = async () => ({
        overallSeverity: 'error',
        summary: { errors: 1, warnings: 0, passed: 5 },
      });

      const service = createTestApprovalService({ getQAReport: qaAdapter.getQAReport });
      const approval = await initiateTestApproval(service, {
        projectId: 'qa-test-project',
        qaErrorPolicy: 'flag',
        actor: 'test-user',
      });
      seedQAReport('qa-test-project', 'error', { errors: 1, warnings: 0, passed: 5 });

      let currentApproval = approval;
      for (const step of APPROVAL_STEPS.slice(1, 6)) {
        const result = await service.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      const result = await service.transition({
        approvalId: currentApproval.id,
        toStep: 'approve_final_export',
        actor: 'test-user',
      });

      assert.ok(result.success);
      assert.equal(result.approval?.currentStep, 'approve_final_export');
      assert.equal(result.approval?.status, 'completed');
    });

    it('allows final approval when QA passes', async () => {
      const approval = await initiateTestApproval(approvalService, { qaErrorPolicy: 'ignore' });

      let currentApproval = approval;
      for (const step of APPROVAL_STEPS.slice(1, 6)) {
        const result = await approvalService.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      const result = await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'approve_final_export',
        actor: 'test-user',
      });

      assert.ok(result.success);
      assert.equal(result.approval?.currentStep, 'approve_final_export');
      assert.equal(result.approval?.status, 'completed');
    });

    it('blocks when no QA report exists and policy is block', async () => {
      const qaAdapter = new SimulatedApprovalAdapter();
      qaAdapter.getQAReport = async () => null;

      const service = createTestApprovalService({ getQAReport: qaAdapter.getQAReport });
      const approval = await initiateTestApproval(service, {
        projectId: 'no-qa-project',
        qaErrorPolicy: 'block',
        actor: 'test-user',
      });

      let currentApproval = approval;
      for (const step of APPROVAL_STEPS.slice(1, 6)) {
        const result = await service.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      const result = await service.transition({
        approvalId: currentApproval.id,
        toStep: 'approve_final_export',
        actor: 'test-user',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /No QA report found/);
    });

    it('allows when no QA report exists and policy is ignore', async () => {
      const qaAdapter = new SimulatedApprovalAdapter();
      qaAdapter.getQAReport = async () => null;

      const service = createTestApprovalService({ getQAReport: qaAdapter.getQAReport });
      const approval = await initiateTestApproval(service, {
        projectId: 'no-qa-project',
        qaErrorPolicy: 'ignore',
        actor: 'test-user',
      });

      let currentApproval = approval;
      for (const step of APPROVAL_STEPS.slice(1, 6)) {
        const result = await service.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      const result = await service.transition({
        approvalId: currentApproval.id,
        toStep: 'approve_final_export',
        actor: 'test-user',
      });

      assert.ok(result.success);
    });

    it('blocks on warnings when policy is block', async () => {
      const qaAdapter = new SimulatedApprovalAdapter();
      qaAdapter.getQAReport = async () => ({
        overallSeverity: 'warning',
        summary: { errors: 0, warnings: 3, passed: 5 },
      });

      const service = createTestApprovalService({ getQAReport: qaAdapter.getQAReport });
      const approval = await initiateTestApproval(service, {
        projectId: 'qa-warning-project',
        qaErrorPolicy: 'block',
        actor: 'test-user',
      });
      seedQAReport('qa-warning-project', 'warning', { errors: 0, warnings: 3, passed: 5 });

      let currentApproval = approval;
      for (const step of APPROVAL_STEPS.slice(1, 6)) {
        const result = await service.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      const result = await service.transition({
        approvalId: currentApproval.id,
        toStep: 'approve_final_export',
        actor: 'test-user',
      });

      assert.ok(!result.success);
      assert.match(result.error ?? '', /QA report has 3 warning/);

      const reviewedWarningResult = await service.transition({
        approvalId: currentApproval.id,
        toStep: 'approve_final_export',
        actor: 'test-user',
        allowQAWarnings: true,
      });
      assert.ok(reviewedWarningResult.success, reviewedWarningResult.error);
    });
  });

  describe('QA job scoping', () => {
    let clock = 0;

    async function addPreview(jobId: string, projectId = 'scoped', kind: 'preview_video' | 'intermediate_render' = 'preview_video') {
      return registry.registerAsset({
        projectId, kind, fileName: 'render.mp4', mimeType: 'video/mp4',
        storageRef: `test/${jobId}.mp4`, contentHash: 'hash', metadata: { jobId },
      });
    }

    /** Each call is newer than the one before, so the last seeded report is the project's latest. */
    function addReport(targetAssetId: string, errors: number, warnings = 0): void {
      clock += 1;
      seedQAReport(`unused-${clock}`, 'pass', { errors: 0, warnings: 0, passed: 1 });
      db.prepare('UPDATE quality_reports SET project_id = ?, target_asset_id = ?, summary_json = ?, overall_severity = ?, created_at = ? WHERE id = ?')
        .run('scoped', targetAssetId, JSON.stringify({ errors, warnings, passed: 5 }),
          errors > 0 ? 'error' : warnings > 0 ? 'warning' : 'pass', new Date(clock * 1000).toISOString(), `qa-unused-${clock}`);
    }

    async function reviewed(jobId: string, qaErrorPolicy: 'block' | 'ignore' = 'block'): Promise<string> {
      const { id } = await approvalService.initiateApproval({ projectId: 'scoped', jobId, actor: 'editor', qaErrorPolicy });
      for (const toStep of APPROVAL_STEPS.slice(1, 6)) {
        assert.ok((await approvalService.transition({ approvalId: id, toStep, actor: 'editor' })).success);
      }
      return id;
    }

    /** Both routes to approve_final_export must refuse and leave the approval where it was. */
    async function assertBlocked(approvalId: string, reason: RegExp): Promise<void> {
      for (const result of [
        await approvalService.transition({ approvalId, toStep: 'approve_final_export', actor: 'editor' }),
        await approvalService.finalizeExport(approvalId, 'editor', { allowQAWarnings: true }),
      ]) {
        assert.equal(result.success, false);
        assert.match(result.error ?? '', reason);
      }
      assert.equal(approvalService.getApproval(approvalId)?.currentStep, 'review_qa_report');
    }

    it("does not let another job's clean report hide this job's errors", async () => {
      addReport((await addPreview('job-a')).id, 2);
      addReport((await addPreview('job-b')).id, 0);
      await assertBlocked(await reviewed('job-a'), /QA report has 2 error/);
    });

    it("does not let another job's clean report stand in for a missing one", async () => {
      await addPreview('job-a');
      addReport((await addPreview('job-b')).id, 0);
      await assertBlocked(await reviewed('job-a'), /No QA report found/);
    });

    for (const [name, errors, warnings] of [['errors', 1, 0], ['warnings', 0, 3]] as const) {
      it(`does not let another job's ${name} block a clean job`, async () => {
        addReport((await addPreview('job-a')).id, 0);
        addReport((await addPreview('job-b')).id, errors, warnings);
        const result = await approvalService.finalizeExport(await reviewed('job-a'), 'editor');
        assert.ok(result.success, result.error);
      });
    }

    it("counts only reports on the job's own preview_video in the same project", async () => {
      addReport((await addPreview('job-a', 'scoped', 'intermediate_render')).id, 0);
      addReport((await addPreview('job-a', 'elsewhere')).id, 0);
      addReport('asset-unknown', 0);
      await assertBlocked(await reviewed('job-a'), /No QA report found/);
    });

    it("still honours the 'ignore' policy when the job has no report", async () => {
      const result = await approvalService.finalizeExport(await reviewed('job-a', 'ignore'), 'editor');
      assert.ok(result.success, result.error);
    });
  });

  describe('Feedback', () => {
    it('records feedback on a step', async () => {
      const approval = await initiateTestApproval(approvalService);

      const result = await approvalService.provideFeedback({
        approvalId: approval.id,
        actor: 'reviewer',
        step: 'review_editing_plan',
        comment: 'Plan looks good but need more details',
      });

      assert.ok(result.success);
      const stored = approvalService.getApproval(approval.id);
      assert.equal(stored?.steps.review_editing_plan.comment, 'Plan looks good but need more details');
      assert.ok(stored?.steps.review_editing_plan.metadata?.feedbackAt);
    });

    it('records feedback in audit log', async () => {
      const approval = await initiateTestApproval(approvalService);

      await approvalService.provideFeedback({
        approvalId: approval.id,
        actor: 'reviewer-1',
        step: 'inspect_preview',
        comment: 'Good quality',
      });

      const auditEntries = auditLog.listRecent(10);
      const feedbackEntry = auditEntries.find((e) => e.category === 'approval' && e.action === 'provide_feedback');
      assert.ok(feedbackEntry);
      assert.equal(feedbackEntry?.actor, 'reviewer-1');
      assert.equal(feedbackEntry?.details?.step, 'inspect_preview');
    });
  });

  describe('Persistence', () => {
    it('retrieves approval by project', async () => {
      const approval = await initiateTestApproval(approvalService, { projectId: 'project-123' });

      const byProject = approvalService.getApprovalByProject('project-123');
      assert.ok(byProject);
      assert.equal(byProject?.id, approval.id);
    });

    it('returns null for non-existent project', async () => {
      const byProject = approvalService.getApprovalByProject('non-existent');
      assert.equal(byProject, null);
    });

    it('returns approval history for project', async () => {
      await initiateTestApproval(approvalService, { projectId: 'history-project', initialComment: 'First approval' });
      // Small delay to ensure different timestamps
      await new Promise((r) => setTimeout(r, 5));
      await initiateTestApproval(approvalService, { projectId: 'history-project', initialComment: 'Second approval' });

      const history = approvalService.getApprovalHistory('history-project');
      assert.equal(history.length, 2);
      assert.ok(history[0] && history[1] && history[0].createdAt >= history[1].createdAt); // Most recent first
    });

    it('persists transition history correctly', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'select_style',
        actor: 'user-1',
      });
      currentApproval = (await approvalService.getApproval(approval.id))!;

      await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'inspect_preview',
        actor: 'user-2',
      });

      const transitions = approvalService.listTransitions(approval.id);
      assert.equal(transitions.length, 3); // initial + 2
      assert.equal(transitions[0]?.actor, 'user-2');
      assert.equal(transitions[1]?.actor, 'user-1');
      assert.equal(transitions[2]?.actor, 'test-user');
    });

    it('updates approval status on each transition', async () => {
      const approval = await initiateTestApproval(approvalService);
      let currentApproval = approval;

      await approvalService.transition({
        approvalId: currentApproval.id,
        toStep: 'select_style',
        actor: 'test-user',
      });
      currentApproval = (await approvalService.getApproval(approval.id))!;

      assert.equal(currentApproval.status, 'in_progress');
      assert.equal(currentApproval.steps.review_editing_plan.status, 'completed');
      assert.equal(currentApproval.steps.select_style.status, 'in_progress');
    });
  });

  describe('Job binding', () => {
    it('persists the job id and looks approvals up by job', async () => {
      const first = await approvalService.initiateApproval({ projectId: 'bound', jobId: 'job-a', actor: 'editor' });
      const second = await approvalService.initiateApproval({ projectId: 'bound', jobId: 'job-b', actor: 'editor' });
      assert.equal(approvalService.getApproval(first.id)?.jobId, 'job-a');
      assert.equal(approvalService.getApprovalByJob('job-a')?.id, first.id);
      assert.equal(approvalService.getApprovalByJob('job-b')?.id, second.id);
      assert.equal(approvalService.getApprovalByJob('job-c'), null);
    });

    it('adds the job column to an existing table and leaves old rows unbound', async () => {
      db.exec(`DROP TABLE approval_transitions; DROP TABLE approvals;
        CREATE TABLE approvals (
          id TEXT PRIMARY KEY, schema_version TEXT NOT NULL, project_id TEXT NOT NULL,
          current_step TEXT NOT NULL, status TEXT NOT NULL, steps_json TEXT NOT NULL,
          qa_error_policy TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        )`);
      db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'appr-old', '1', 'legacy', 'review_qa_report', 'in_progress', JSON.stringify(createInitialStepState()),
        'block', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
      );

      const upgraded = createTestApprovalService();
      createTestApprovalService(); // a second start must not try to add the column again

      const old = upgraded.getApproval('appr-old');
      assert.equal(old?.currentStep, 'review_qa_report');
      assert.equal(old?.jobId, undefined);
      const added = await upgraded.initiateApproval({ projectId: 'legacy', jobId: 'job-new', actor: 'editor' });
      assert.equal(upgraded.getApprovalByJob('job-new')?.id, added.id);
    });
  });

  describe('Final Export Approval', () => {
    it('prevents auto-approval without explicit sign-off', async () => {
      const approval = await initiateTestApproval(approvalService, { qaErrorPolicy: 'ignore' });
      let currentApproval = approval;

      // Progress to review_qa_report
      for (const step of APPROVAL_STEPS.slice(1, 6)) {
        const result = await approvalService.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      // Readiness alone does not complete the approval; explicit sign-off is still required.
      const canApprove = approvalService.canApproveExport(currentApproval.id);
      assert.ok(canApprove.canApprove);
      assert.equal(approvalService.getApproval(currentApproval.id)?.status, 'in_progress');

      // Finalize export
      const result = await approvalService.finalizeExport(currentApproval.id, 'approver');
      assert.ok(result.success);
      assert.equal(result.approval?.status, 'completed');
    });

    it('blocks finalize before the QA review step', async () => {
      const approval = await initiateTestApproval(approvalService);

      const result = await approvalService.finalizeExport(approval.id, 'approver');
      assert.ok(!result.success);
      assert.match(result.error ?? '', /Must be at review_qa_report step/);
    });

    it('blocks finalize if already completed', async () => {
      const approval = await initiateTestApproval(approvalService, { qaErrorPolicy: 'ignore' });
      let currentApproval = approval;

      for (const step of APPROVAL_STEPS.slice(1)) {
        const result = await approvalService.transition({
          approvalId: currentApproval.id,
          toStep: step,
          actor: 'test-user',
        });
        currentApproval = result.approval!;
      }

      // Already completed
      const canApprove = approvalService.canApproveExport(currentApproval.id);
      assert.ok(!canApprove.canApprove);
      assert.equal(canApprove.reason, 'Export already approved');

      const result = await approvalService.finalizeExport(currentApproval.id, 'approver');
      assert.ok(!result.success);
      assert.match(result.error ?? '', /Export already approved/);
    });
  });

  describe('Constants and Configuration', () => {
    it('has all 7 approval steps in correct order', () => {
      assert.deepEqual(APPROVAL_STEPS, [
        'review_editing_plan',
        'select_style',
        'inspect_preview',
        'provide_feedback',
        'request_revisions',
        'review_qa_report',
        'approve_final_export',
      ]);
    });

    it('has correct step order mapping', () => {
      assert.equal(STEP_ORDER.review_editing_plan, 1);
      assert.equal(STEP_ORDER.select_style, 2);
      assert.equal(STEP_ORDER.inspect_preview, 3);
      assert.equal(STEP_ORDER.provide_feedback, 4);
      assert.equal(STEP_ORDER.request_revisions, 5);
      assert.equal(STEP_ORDER.review_qa_report, 6);
      assert.equal(STEP_ORDER.approve_final_export, 7);
    });

    it('has valid transitions defined for each step', () => {
      assert.deepEqual(VALID_TRANSITIONS.review_editing_plan, ['select_style']);
      assert.deepEqual(VALID_TRANSITIONS.select_style, ['inspect_preview', 'review_editing_plan']);
      assert.deepEqual(VALID_TRANSITIONS.inspect_preview, ['provide_feedback', 'select_style']);
      assert.deepEqual(VALID_TRANSITIONS.provide_feedback, ['request_revisions', 'inspect_preview']);
      assert.deepEqual(VALID_TRANSITIONS.request_revisions, ['review_qa_report', 'provide_feedback']);
      assert.deepEqual(VALID_TRANSITIONS.review_qa_report, ['approve_final_export', 'request_revisions']);
      assert.deepEqual(VALID_TRANSITIONS.approve_final_export, []);
    });

    it('has correct default config', () => {
      assert.equal(DEFAULT_APPROVAL_CONFIG.qaErrorPolicy, 'block');
      assert.equal(DEFAULT_APPROVAL_CONFIG.requireExplicitSignOff, true);
    });

    it('creates correct initial step state', () => {
      const steps = createInitialStepState();
      assert.equal(steps.review_editing_plan.status, 'pending');
      assert.equal(steps.review_editing_plan.revisionCount, 0);
      assert.ok(!steps.review_editing_plan.actor);
      assert.ok(!steps.review_editing_plan.startedAt);
    });
  });
});