import type { DatabaseSync } from 'node:sqlite';
import type { AssetAndModelRegistry } from '../registry/index.ts';
import type { Logger } from '../../core/logging/logger.ts';
import type { AuditLogStore, AuditEntryInput } from '../../core/security/audit-log.ts';
import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import {
  APPROVAL_STEPS,
  APPROVAL_STATUSES,
  QA_ERROR_POLICIES,
  type ApprovalStep,
  type ApprovalStatus,
  type QAErrorPolicy,
  type ApprovalState,
  type StepState,
  type ApprovalRecord,
  type ApprovalTransitionRecord,
  type ApprovalTransition,
  type InitiateApprovalInput,
  type TransitionInput,
  type TransitionResult,
  type FeedbackInput,
  type RevisionRequestInput,
  type QAGateCheckResult,
  DEFAULT_APPROVAL_CONFIG,
  createInitialStepState,
  STEP_ORDER,
  VALID_TRANSITIONS,
} from './contracts.ts';

export interface ApprovalWorkflowConfig {
  qaErrorPolicy?: QAErrorPolicy;
  requireExplicitSignOff?: boolean;
}

export interface ApprovalWorkflowPorts {
  getQAReport(qaReportId: string): Promise<{
    overallSeverity: 'pass' | 'warning' | 'error';
    summary: { errors: number; warnings: number; passed: number };
  } | null>;
}

export class SimulatedApprovalAdapter implements ApprovalWorkflowPorts {
  async getQAReport(qaReportId: string): Promise<{
    overallSeverity: 'pass' | 'warning' | 'error';
    summary: { errors: number; warnings: number; passed: number };
  } | null> {
    return {
      overallSeverity: 'pass',
      summary: { errors: 0, warnings: 0, passed: 10 },
    };
  }
}

function isValidStep(step: string): step is ApprovalStep {
  return APPROVAL_STEPS.includes(step as ApprovalStep);
}

function isValidStatus(status: string): status is ApprovalStatus {
  return APPROVAL_STATUSES.includes(status as ApprovalStatus);
}

function isValidQAErrorPolicy(policy: string): policy is QAErrorPolicy {
  return QA_ERROR_POLICIES.includes(policy as QAErrorPolicy);
}

interface ApprovalRow {
  id: string;
  schema_version: string;
  project_id: string;
  job_id: string | null;
  current_step: string;
  status: string;
  steps_json: string;
  qa_error_policy: string;
  created_at: string;
  updated_at: string;
}

function toApprovalState(row: ApprovalRow): ApprovalState {
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    projectId: row.project_id,
    ...(row.job_id !== null ? { jobId: row.job_id } : {}),
    currentStep: row.current_step as ApprovalStep,
    status: row.status as ApprovalStatus,
    steps: JSON.parse(row.steps_json) as Record<ApprovalStep, StepState>,
    qaErrorPolicy: row.qa_error_policy as QAErrorPolicy,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateTransition(
  currentStep: ApprovalStep,
  toStep: ApprovalStep,
  steps: Record<ApprovalStep, StepState>
): { valid: boolean; error?: string } {
  if (currentStep === toStep) {
    return { valid: false, error: `Cannot transition to same step: ${currentStep}` };
  }

  const currentIndex = STEP_ORDER[currentStep];
  const targetIndex = STEP_ORDER[toStep];

  const allowedNextSteps = VALID_TRANSITIONS[currentStep] ?? [];
  if (!allowedNextSteps.includes(toStep)) {
    return {
      valid: false,
      error: `Invalid transition from ${currentStep} to ${toStep}. Allowed: ${allowedNextSteps.join(', ')}`,
    };
  }

  if (targetIndex < currentIndex) {
    const currentStepState = steps[currentStep];
    if (currentStepState?.status !== 'completed' && currentStepState?.status !== 'revision_requested') {
      return {
        valid: false,
        error: `Cannot go back to ${toStep} from ${currentStep} unless current step is completed or revision_requested`,
      };
    }
  }

  return { valid: true };
}

export class ApprovalWorkflowService {
  private readonly db: DatabaseSync;
  private readonly registry: AssetAndModelRegistry;
  private readonly auditLog: AuditLogStore;
  private readonly ports: ApprovalWorkflowPorts;
  private readonly logger: Logger;
  private readonly config: ApprovalWorkflowConfig;

  constructor(deps: {
    db: DatabaseSync;
    registry: AssetAndModelRegistry;
    auditLog: AuditLogStore;
    ports?: ApprovalWorkflowPorts;
    logger: Logger;
    config?: ApprovalWorkflowConfig;
  }) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.auditLog = deps.auditLog;
    this.ports = deps.ports ?? new SimulatedApprovalAdapter();
    this.logger = deps.logger.child({ system: 'approval-workflow' });
    this.config = { ...DEFAULT_APPROVAL_CONFIG, ...deps.config };

    this.ensureTables();
  }

  private ensureTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        project_id TEXT NOT NULL,
        current_step TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        qa_error_policy TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_project ON approvals(project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS approval_transitions (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        from_step TEXT NOT NULL,
        to_step TEXT NOT NULL,
        actor TEXT NOT NULL,
        comment TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (approval_id) REFERENCES approvals(id)
      );
      CREATE INDEX IF NOT EXISTS idx_approval_transitions_approval ON approval_transitions(approval_id, created_at DESC);
    `);
    // Added after the table first shipped; existing rows stay NULL and so can never sign off a job.
    const columns = this.db.prepare('PRAGMA table_info(approvals)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'job_id')) {
      this.db.exec('ALTER TABLE approvals ADD COLUMN job_id TEXT');
    }
  }

  async initiateApproval(input: InitiateApprovalInput): Promise<ApprovalState> {
    const { projectId, jobId, qaErrorPolicy, actor, initialComment } = input;
    const effectiveQaErrorPolicy = qaErrorPolicy ?? this.config.qaErrorPolicy ?? DEFAULT_APPROVAL_CONFIG.qaErrorPolicy;

    const id = createId('appr');
    const createdAt = nowIso();
    const steps = createInitialStepState();

    const initialStepState: StepState = {
      status: 'in_progress',
      actor,
      startedAt: createdAt,
      revisionCount: 0,
    };
    if (initialComment !== undefined) initialStepState.comment = initialComment;
    steps.review_editing_plan = initialStepState;

    const approvalState: ApprovalState = {
      id,
      schemaVersion: SCHEMA_VERSION,
      projectId,
      ...(jobId !== undefined ? { jobId } : {}),
      currentStep: 'review_editing_plan',
      status: 'in_progress',
      steps,
      qaErrorPolicy: effectiveQaErrorPolicy,
      createdAt,
      updatedAt: createdAt,
    };

    this.db
      .prepare(
        `INSERT INTO approvals (id, schema_version, project_id, job_id, current_step, status, steps_json, qa_error_policy, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        approvalState.id,
        approvalState.schemaVersion,
        approvalState.projectId,
        approvalState.jobId ?? null,
        approvalState.currentStep,
        approvalState.status,
        JSON.stringify(approvalState.steps),
        approvalState.qaErrorPolicy,
        approvalState.createdAt,
        approvalState.updatedAt,
      );

    this.recordTransition({
      approvalId: id,
      fromStep: 'start',
      toStep: 'review_editing_plan',
      actor,
      ...(initialComment !== undefined ? { comment: initialComment } : {}),
      metadata: { action: 'initiate' },
    });

    this.auditLog.record({
      category: 'approval',
      action: 'initiate_approval',
      actor,
      outcome: 'allowed',
      details: { approvalId: id, projectId, ...(jobId !== undefined ? { jobId } : {}), qaErrorPolicy: effectiveQaErrorPolicy, ...(initialComment !== undefined ? { initialComment } : {}) },
    });

    this.logger.info('Approval workflow initiated', { approvalId: id, projectId, actor });
    return approvalState;
  }

  async transition(input: TransitionInput): Promise<TransitionResult> {
    const { approvalId, toStep, actor, comment, metadata, allowQAWarnings } = input;

    const approval = this.getApproval(approvalId);
    if (!approval) {
      return { success: false, error: `Approval not found: ${approvalId}` };
    }

    const validation = validateTransition(approval.currentStep, toStep, approval.steps);
    if (!validation.valid) {
      this.auditLog.record({
        category: 'approval',
        action: 'transition_blocked',
        actor,
        outcome: 'blocked',
        details: { approvalId, fromStep: approval.currentStep, toStep, ...(validation.error !== undefined ? { error: validation.error } : {}) },
      });
      return { success: false, error: validation.error ?? 'Invalid transition' };
    }

    if (toStep === 'approve_final_export') {
      const qaGateResult = await this.checkQAGate(approval, allowQAWarnings === true);
      if (!qaGateResult.canProceed) {
        this.auditLog.record({
          category: 'approval',
          action: 'qa_gate_blocked',
          actor,
          outcome: 'blocked',
          details: {
            approvalId,
            ...(qaGateResult.reason !== undefined ? { reason: qaGateResult.reason } : {}),
            ...(qaGateResult.qaReportId !== undefined ? { qaReportId: qaGateResult.qaReportId } : {}),
          },
        });
        return { success: false, error: qaGateResult.reason ?? 'QA gate check failed' };
      }
    }

    const fromStep = approval.currentStep;
    const now = nowIso();

    const fromStepState: StepState = {
      ...approval.steps[fromStep],
      status: 'completed',
      completedAt: now,
    };
    approval.steps[fromStep] = fromStepState;

    const toStepState: StepState = {
      ...approval.steps[toStep],
      status: 'in_progress',
      actor,
      startedAt: now,
      revisionCount: approval.steps[toStep].revisionCount,
    };
    if (comment !== undefined) toStepState.comment = comment;
    approval.steps[toStep] = toStepState;

    approval.currentStep = toStep;
    approval.status = toStep === 'approve_final_export' ? 'completed' : 'in_progress';
    approval.updatedAt = now;

    this.db
      .prepare(
        `UPDATE approvals SET current_step = ?, status = ?, steps_json = ?, updated_at = ? WHERE id = ?`
      )
      .run(approval.currentStep, approval.status, JSON.stringify(approval.steps), approval.updatedAt, approval.id);

    const transitionRecord = this.recordTransition({
      approvalId,
      fromStep,
      toStep,
      actor,
      ...(comment !== undefined ? { comment } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    });
    const transition: ApprovalTransition = {
      fromStep,
      toStep,
      actor,
      timestamp: transitionRecord.timestamp,
      ...(comment !== undefined ? { comment } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };

    this.auditLog.record({
      category: 'approval',
      action: 'transition',
      actor,
      outcome: 'succeeded',
      details: { approvalId, fromStep, toStep, ...(comment !== undefined ? { comment } : {}) },
    });

    this.logger.info('Approval transition completed', { approvalId, fromStep, toStep, actor });
    return { success: true, approval, transition };
  }

  async provideFeedback(input: FeedbackInput): Promise<TransitionResult> {
    const { approvalId, actor, step, comment, metadata } = input;

    const approval = this.getApproval(approvalId);
    if (!approval) {
      return { success: false, error: `Approval not found: ${approvalId}` };
    }

    if (!isValidStep(step)) {
      return { success: false, error: `Invalid step: ${step}` };
    }

    const stepState = approval.steps[step];
    if (!stepState) {
      return { success: false, error: `Step not found: ${step}` };
    }

    stepState.comment = comment;
    stepState.metadata = { ...(stepState.metadata ?? {}), ...metadata, feedbackAt: nowIso() };

    approval.updatedAt = nowIso();
    this.db
      .prepare(`UPDATE approvals SET steps_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(approval.steps), approval.updatedAt, approval.id);

    this.auditLog.record({
      category: 'approval',
      action: 'provide_feedback',
      actor,
      outcome: 'succeeded',
      details: { approvalId, step, comment },
    });

    this.logger.info('Feedback provided', { approvalId, step, actor });
    return { success: true, approval };
  }

  async requestRevision(input: RevisionRequestInput): Promise<TransitionResult> {
    const { approvalId, actor, fromStep, toStep, comment, metadata } = input;

    const approval = this.getApproval(approvalId);
    if (!approval) {
      return { success: false, error: `Approval not found: ${approvalId}` };
    }

    if (!isValidStep(fromStep) || !isValidStep(toStep)) {
      return { success: false, error: `Invalid step(s): ${fromStep} -> ${toStep}` };
    }

    const fromIndex = STEP_ORDER[fromStep];
    const toIndex = STEP_ORDER[toStep];

    if (toIndex >= fromIndex) {
      return { success: false, error: 'Revision must go back to an earlier step' };
    }

    const now = nowIso();

    const fromStepState: StepState = {
      ...approval.steps[fromStep],
      status: 'revision_requested',
      completedAt: now,
      comment,
      revisionCount: approval.steps[fromStep].revisionCount + 1,
    };
    approval.steps[fromStep] = fromStepState;

    const toStepState: StepState = {
      ...approval.steps[toStep],
      status: 'in_progress',
      actor,
      startedAt: now,
      comment,
      revisionCount: approval.steps[toStep].revisionCount,
    };
    approval.steps[toStep] = toStepState;

    approval.currentStep = toStep;
    approval.status = 'in_progress';
    approval.updatedAt = now;

    this.db
      .prepare(
        `UPDATE approvals SET current_step = ?, status = ?, steps_json = ?, updated_at = ? WHERE id = ?`
      )
      .run(approval.currentStep, approval.status, JSON.stringify(approval.steps), approval.updatedAt, approval.id);

    const transitionRecord = this.recordTransition({
      approvalId,
      fromStep,
      toStep,
      actor,
      comment,
      metadata: { ...metadata, revision: true, revisionCount: approval.steps[fromStep].revisionCount },
    });
    const transition: ApprovalTransition = {
      fromStep,
      toStep,
      actor,
      timestamp: transitionRecord.timestamp,
      comment,
      metadata: { ...metadata, revision: true, revisionCount: approval.steps[fromStep].revisionCount },
    };

    this.auditLog.record({
      category: 'approval',
      action: 'request_revision',
      actor,
      outcome: 'succeeded',
      details: { approvalId, fromStep, toStep, comment, revisionCount: approval.steps[fromStep].revisionCount },
    });

    this.logger.info('Revision requested', { approvalId, fromStep, toStep, actor, revisionCount: approval.steps[fromStep].revisionCount });
    return { success: true, approval, transition };
  }

  private async checkQAGate(approval: ApprovalState, allowWarnings = false): Promise<QAGateCheckResult> {
    let qaReports: Array<{
      id: string;
      overall_severity: string;
      summary_json: string;
    }> = [];

    // A job's approval counts only QA of that job's own preview; only unbound approvals see the whole project.
    const qaJobId = approval.jobId ?? null;

    try {
      qaReports = this.db
        .prepare(
          `SELECT id, overall_severity, summary_json FROM quality_reports AS report
           WHERE project_id = ?1 AND (?2 IS NULL OR EXISTS (
             SELECT 1 FROM assets WHERE assets.id = report.target_asset_id AND assets.project_id = report.project_id
               AND assets.kind = 'preview_video' AND json_extract(assets.metadata_json, '$.jobId') = ?2
           ))
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .all(approval.projectId, qaJobId) as Array<{
          id: string;
          overall_severity: string;
          summary_json: string;
        }>;
    } catch (error) {
      if (error instanceof Error && error.message.includes('no such table: quality_reports')) {
        qaReports = [];
      } else {
        throw error;
      }
    }

    const qaErrorPolicy = approval.qaErrorPolicy;

    if (qaReports.length === 0) {
      const result: QAGateCheckResult = {
        canProceed: qaErrorPolicy === 'ignore',
      };
      if (qaErrorPolicy !== 'ignore') {
        result.reason = qaJobId === null ? 'No QA report found for project' : `No QA report found for job ${qaJobId}`;
        result.overallSeverity = 'error';
      }
      return result;
    }

    const latestQA = qaReports[0];
    if (!latestQA) {
      const result: QAGateCheckResult = {
        canProceed: qaErrorPolicy === 'ignore',
      };
      if (qaErrorPolicy !== 'ignore') {
        result.reason = qaJobId === null ? 'No QA report found for project' : `No QA report found for job ${qaJobId}`;
        result.overallSeverity = 'error';
      }
      return result;
    }
    const summary = JSON.parse(latestQA.summary_json) as { errors: number; warnings: number; passed: number };
    const overallSeverity = latestQA.overall_severity as 'pass' | 'warning' | 'error';

    if (allowWarnings && summary.errors > 0) {
      return {
        canProceed: false,
        reason: `QA report has ${summary.errors} error(s). Interactive sign-off still blocks errors`,
        qaReportId: latestQA.id,
        overallSeverity,
      };
    }

    if (summary.errors > 0) {
      if (qaErrorPolicy === 'block') {
        return {
          canProceed: false,
          reason: `QA report has ${summary.errors} error(s). Policy: block`,
          qaReportId: latestQA.id,
          overallSeverity,
        };
      }
      if (qaErrorPolicy === 'flag') {
        return {
          canProceed: true,
          reason: `QA report has ${summary.errors} error(s). Policy: flag (proceeding with warning)`,
          qaReportId: latestQA.id,
          overallSeverity,
        };
      }
    }

    if (summary.errors === 0 && summary.warnings > 0) {
      if (qaErrorPolicy === 'block' && !allowWarnings) {
        return {
          canProceed: false,
          reason: `QA report has ${summary.warnings} warning(s). Policy: block`,
          qaReportId: latestQA.id,
          overallSeverity,
        };
      }
    }

    return { canProceed: true, qaReportId: latestQA.id, overallSeverity };
  }

  private recordTransition(input: {
    approvalId: string;
    fromStep: ApprovalStep | 'start';
    toStep: ApprovalStep;
    actor: string;
    comment?: string;
    metadata?: Record<string, unknown>;
  }): ApprovalTransitionRecord {
    const transitionId = createId('tran');
    const now = nowIso();

    const record: ApprovalTransitionRecord = {
      id: transitionId,
      approvalId: input.approvalId,
      fromStep: input.fromStep,
      toStep: input.toStep,
      actor: input.actor,
      createdAt: now,
      timestamp: now,
    };
    if (input.comment !== undefined) record.comment = input.comment;
    if (input.metadata !== undefined) record.metadataJson = JSON.stringify(input.metadata);

    this.db
      .prepare(
        `INSERT INTO approval_transitions (id, approval_id, from_step, to_step, actor, comment, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.approvalId,
        record.fromStep,
        record.toStep,
        record.actor,
        record.comment ?? null,
        record.metadataJson ?? null,
        record.createdAt,
      );

    return record;
  }

  getApproval(approvalId: string): ApprovalState | null {
    const row = this.db
      .prepare('SELECT * FROM approvals WHERE id = ?')
      .get(approvalId) as ApprovalRow | undefined;
    return row ? toApprovalState(row) : null;
  }

  getApprovalByProject(projectId: string): ApprovalState | null {
    const row = this.db
      .prepare('SELECT * FROM approvals WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(projectId) as ApprovalRow | undefined;
    return row ? toApprovalState(row) : null;
  }

  getApprovalByJob(jobId: string): ApprovalState | null {
    const row = this.db
      .prepare('SELECT * FROM approvals WHERE job_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get(jobId) as ApprovalRow | undefined;
    return row ? toApprovalState(row) : null;
  }

  listTransitions(approvalId: string, limit = 50): ApprovalTransitionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM approval_transitions WHERE approval_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(approvalId, limit) as Array<{
        id: string;
        approval_id: string;
        from_step: string;
        to_step: string;
        actor: string;
        comment: string | null;
        metadata_json: string | null;
        created_at: string;
      }>;

    return rows.map((row) => ({
      id: row.id,
      approvalId: row.approval_id,
      fromStep: row.from_step,
      toStep: row.to_step,
      actor: row.actor,
      ...(row.comment !== null ? { comment: row.comment } : {}),
      ...(row.metadata_json !== null ? { metadataJson: row.metadata_json } : {}),
      createdAt: row.created_at,
      timestamp: row.created_at,
    }));
  }

  getApprovalHistory(projectId: string): ApprovalState[] {
    const rows = this.db
      .prepare('SELECT * FROM approvals WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as unknown as ApprovalRow[];
    return rows.map(toApprovalState);
  }

  canApproveExport(approvalId: string): { canApprove: boolean; reason?: string } {
    const approval = this.getApproval(approvalId);
    if (!approval) {
      return { canApprove: false, reason: 'Approval not found' };
    }

    if (approval.status === 'completed') {
      return { canApprove: false, reason: 'Export already approved' };
    }

    if (approval.currentStep !== 'review_qa_report') {
      return { canApprove: false, reason: `Must be at review_qa_report step, currently at ${approval.currentStep}` };
    }

    return { canApprove: true };
  }

  async finalizeExport(approvalId: string, actor: string, options?: { allowQAWarnings?: boolean }): Promise<TransitionResult> {
    const approval = this.getApproval(approvalId);
    if (!approval) {
      return { success: false, error: 'Approval not found' };
    }
    if (approval.status === 'completed') {
      return { success: false, error: 'Export already approved' };
    }
    if (approval.currentStep !== 'review_qa_report') {
      return { success: false, error: `Must be at review_qa_report step, currently at ${approval.currentStep}` };
    }

    return this.transition({
      approvalId,
      toStep: 'approve_final_export',
      actor,
      comment: options?.allowQAWarnings === true
        ? 'Final export approved after human review of QA warnings'
        : 'Final export approved',
      metadata: { finalExport: true, ...(options?.allowQAWarnings === true ? { warningsReviewed: true } : {}) },
      ...(options?.allowQAWarnings === true ? { allowQAWarnings: true } : {}),
    });
  }
}