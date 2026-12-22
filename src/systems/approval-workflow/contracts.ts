import type { AssetKind } from '../registry/index.ts';

export const APPROVAL_STEPS = [
  'review_editing_plan',
  'select_style',
  'inspect_preview',
  'provide_feedback',
  'request_revisions',
  'review_qa_report',
  'approve_final_export',
] as const;

export type ApprovalStep = (typeof APPROVAL_STEPS)[number];

export const APPROVAL_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'rejected',
  'revision_requested',
] as const;

export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const QA_ERROR_POLICIES = [
  'block',
  'flag',
  'ignore',
] as const;

export type QAErrorPolicy = (typeof QA_ERROR_POLICIES)[number];

export interface ApprovalTransition {
  fromStep: ApprovalStep | 'start';
  toStep: ApprovalStep;
  actor: string;
  timestamp: string;
  comment?: string;
  metadata?: Record<string, unknown>;
}

export interface ApprovalState {
  id: string;
  schemaVersion: string;
  projectId: string;
  /** The only job this approval can sign off. Absent on rows written before approvals were job-scoped. */
  jobId?: string;
  currentStep: ApprovalStep;
  status: ApprovalStatus;
  steps: Record<ApprovalStep, StepState>;
  qaErrorPolicy: QAErrorPolicy;
  createdAt: string;
  updatedAt: string;
}

export interface StepState {
  status: ApprovalStatus;
  actor?: string;
  startedAt?: string;
  completedAt?: string;
  comment?: string;
  metadata?: Record<string, unknown>;
  revisionCount: number;
}

export interface ApprovalRecord {
  id: string;
  schemaVersion: string;
  projectId: string;
  currentStep: ApprovalStep;
  status: ApprovalStatus;
  stepsJson: string;
  qaErrorPolicy: QAErrorPolicy;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalTransitionRecord {
  id: string;
  approvalId: string;
  fromStep: string;
  toStep: string;
  actor: string;
  comment?: string;
  metadataJson?: string;
  createdAt: string;
  timestamp: string;
}

export interface InitiateApprovalInput {
  projectId: string;
  jobId?: string;
  qaErrorPolicy?: QAErrorPolicy;
  actor: string;
  initialComment?: string;
}

export interface TransitionInput {
  approvalId: string;
  toStep: ApprovalStep;
  actor: string;
  comment?: string;
  allowQAWarnings?: boolean;
  metadata?: Record<string, unknown>;
}

export interface TransitionResult {
  success: boolean;
  error?: string;
  approval?: ApprovalState;
  transition?: ApprovalTransition;
}

export interface FeedbackInput {
  approvalId: string;
  actor: string;
  step: ApprovalStep;
  comment: string;
  metadata?: Record<string, unknown>;
}

export interface RevisionRequestInput {
  approvalId: string;
  actor: string;
  fromStep: ApprovalStep;
  toStep: ApprovalStep;
  comment: string;
  metadata?: Record<string, unknown>;
}

export interface QAGateCheckResult {
  canProceed: boolean;
  reason?: string;
  qaReportId?: string;
  overallSeverity?: 'pass' | 'warning' | 'error';
}

export const DEFAULT_APPROVAL_CONFIG = {
  qaErrorPolicy: 'block' as QAErrorPolicy,
  requireExplicitSignOff: true,
} as const;

export function createInitialStepState(): Record<ApprovalStep, StepState> {
  return {
    review_editing_plan: { status: 'pending', revisionCount: 0 },
    select_style: { status: 'pending', revisionCount: 0 },
    inspect_preview: { status: 'pending', revisionCount: 0 },
    provide_feedback: { status: 'pending', revisionCount: 0 },
    request_revisions: { status: 'pending', revisionCount: 0 },
    review_qa_report: { status: 'pending', revisionCount: 0 },
    approve_final_export: { status: 'pending', revisionCount: 0 },
  };
}

export const STEP_ORDER: Record<ApprovalStep, number> = {
  review_editing_plan: 1,
  select_style: 2,
  inspect_preview: 3,
  provide_feedback: 4,
  request_revisions: 5,
  review_qa_report: 6,
  approve_final_export: 7,
};

export const VALID_TRANSITIONS: Record<ApprovalStep, ApprovalStep[]> = {
  review_editing_plan: ['select_style'],
  select_style: ['inspect_preview', 'review_editing_plan'],
  inspect_preview: ['provide_feedback', 'select_style'],
  provide_feedback: ['request_revisions', 'inspect_preview'],
  request_revisions: ['review_qa_report', 'provide_feedback'],
  review_qa_report: ['approve_final_export', 'request_revisions'],
  approve_final_export: [],
};