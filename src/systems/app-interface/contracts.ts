import type { ApprovalState, ApprovalStep, QAErrorPolicy, TransitionResult } from '../approval-workflow/index.ts';
import type { DispatchOutcome, JobRecord } from '../resource-manager/index.ts';
import type { AssetRecord } from '../registry/index.ts';
import type { QualityReport } from '../quality-assurance/index.ts';
import type { NaturalLanguageStyleResult, StyleProfile } from '../style-intelligence/index.ts';

export interface EditingInstructionInput {
  projectId: string;
  styleProfileId: string;
  instruction: string;
  actor: string;
}

export interface EditingInstructionResult {
  style: NaturalLanguageStyleResult;
  styleProfile: StyleProfile | null;
}

export interface StartEditingJobInput {
  projectId: string;
  actor: string;
  styleProfileId: string;
  sourceAssetIds: string[];
  instruction: string;
  idempotencyKey: string;
}

export interface StartEditingJobResult {
  job: JobRecord;
  dispatch: DispatchOutcome;
  deduplicated: boolean;
}

export interface ReviewSnapshot {
  projectId: string;
  approval: ApprovalState | null;
  previews: AssetRecord[];
  qaReports: QualityReport[];
}

export interface AppInterfacePorts {
  translateInstruction(input: {
    baseStyleId: string;
    instruction: string;
    useAIGateway: true;
    persistNewVersion: true;
  }): Promise<NaturalLanguageStyleResult>;
  getStyleProfile(id: string): StyleProfile;
  listProjectAssets(projectId: string, kind: 'preview_video'): AssetRecord[];
  listQAReports(projectId: string, limit?: number): QualityReport[];
  getApprovalByProject(projectId: string): ApprovalState | null;
  initiateApproval(input: { projectId: string; actor: string; qaErrorPolicy?: QAErrorPolicy }): Promise<ApprovalState>;
  transition(input: { approvalId: string; toStep: ApprovalStep; actor: string; comment?: string }): Promise<TransitionResult>;
  finalizeExport(approvalId: string, actor: string, options?: { allowQAWarnings?: boolean }): Promise<TransitionResult>;
  getJob(jobId: string): JobRecord;
  completeApprovedJob(jobId: string): JobRecord;
  submitJob(input: {
    projectId: string;
    jobType: string;
    idempotencyKey: string;
    requiredCapabilities: string[];
    stageNames: string[];
    payload: Record<string, unknown>;
  }): { job: JobRecord; deduplicated: boolean };
  dispatchJob(jobId: string, options: { requireHumanApprovalOnSuccess: true }): Promise<DispatchOutcome>;
}
