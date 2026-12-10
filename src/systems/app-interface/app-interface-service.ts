import type { ApprovalState, ApprovalStep, QAErrorPolicy, TransitionResult } from '../approval-workflow/index.ts';
import type { ApprovalWorkflowService } from '../approval-workflow/index.ts';
import type { AssetAndModelRegistry } from '../registry/index.ts';
import type { QualityAssuranceService } from '../quality-assurance/index.ts';
import type { ResourceManager } from '../resource-manager/index.ts';
import type { EditingStyleService } from '../style-intelligence/index.ts';
import type { AppInterfacePorts, EditingInstructionInput, EditingInstructionResult, ReviewSnapshot, StartEditingJobInput, StartEditingJobResult } from './contracts.ts';

/** System 11 application facade. Existing systems remain responsible for policy and persistence. */
export class AppInterfaceService {
  private readonly ports: AppInterfacePorts;

  constructor(ports: AppInterfacePorts) {
    this.ports = ports;
  }

  async submitInstruction(input: EditingInstructionInput): Promise<EditingInstructionResult> {
    if (!input.instruction.trim()) throw new Error('Editing instruction must not be empty');
    const style = await this.ports.translateInstruction({
      baseStyleId: input.styleProfileId,
      instruction: input.instruction,
      useAIGateway: true,
      persistNewVersion: true,
    });
    return {
      style,
      styleProfile: style.updatedProfile ?? this.ports.getStyleProfile(input.styleProfileId),
    };
  }

  getReviewSnapshot(projectId: string): ReviewSnapshot {
    return {
      projectId,
      approval: this.ports.getApprovalByProject(projectId),
      previews: this.ports.listProjectAssets(projectId, 'preview_video'),
      qaReports: this.ports.listQAReports(projectId),
    };
  }

  async beginApproval(input: { projectId: string; actor: string; qaErrorPolicy?: QAErrorPolicy }): Promise<ApprovalState> {
    const existing = this.ports.getApprovalByProject(input.projectId);
    if (existing && existing.status !== 'completed') return existing;
    return this.ports.initiateApproval(input);
  }

  transitionApproval(input: { approvalId: string; toStep: ApprovalStep; actor: string; comment?: string }): Promise<TransitionResult> {
    return this.ports.transition(input);
  }

  async signOffExport(approvalId: string, actor: string, jobId: string, options?: { allowQAWarnings?: boolean }): Promise<TransitionResult> {
    const job = this.ports.getJob(jobId);
    if (job.state !== 'AWAITING_APPROVAL') {
      return { success: false, error: `Job is not awaiting approval: ${job.id} (${job.state})` };
    }
    const approval = this.ports.getApprovalByProject(job.projectId);
    if (!approval || approval.id !== approvalId) {
      return { success: false, error: `Approval ${approvalId} does not match job ${job.id}` };
    }
    const approvalResult = await this.ports.finalizeExport(approvalId, actor, options);
    if (!approvalResult.success) return approvalResult;
    this.ports.completeApprovedJob(jobId);
    return approvalResult;
  }

  async startEditingJob(input: StartEditingJobInput): Promise<StartEditingJobResult> {
    if (input.sourceAssetIds.length === 0) throw new Error('At least one source asset is required');
    if (!input.instruction.trim()) throw new Error('Editing instruction must not be empty');
    const style = this.ports.getStyleProfile(input.styleProfileId);
    const submitted = this.ports.submitJob({
      projectId: input.projectId,
      jobType: 'conversational_video_edit',
      idempotencyKey: input.idempotencyKey,
      requiredCapabilities: ['cpu'],
      stageNames: ['apply_style', 'render_preview', 'quality_assurance'],
      payload: {
        instruction: input.instruction,
        requestedBy: input.actor,
        styleProfileId: style.id,
        styleProfileVersion: style.version,
        inputAssetIds: [...input.sourceAssetIds],
      },
    });
    // No spend token is supplied: ResourceManager and CostGuard enforce existing zero-spend rules.
    const dispatch = await this.ports.dispatchJob(submitted.job.id, { requireHumanApprovalOnSuccess: true });
    return { job: dispatch.job ?? submitted.job, dispatch, deduplicated: submitted.deduplicated };
  }
}

export function createAppInterfacePorts(deps: {
  styleIntelligence: EditingStyleService;
  approvals: ApprovalWorkflowService;
  resourceManager: ResourceManager;
  registry: AssetAndModelRegistry;
  qualityAssurance: QualityAssuranceService;
}): AppInterfacePorts {
  return {
    translateInstruction: (input) => deps.styleIntelligence.translateNaturalLanguage(input),
    getStyleProfile: (id) => deps.styleIntelligence.getProfile(id),
    listProjectAssets: (projectId, kind) => deps.registry.listProjectAssets(projectId, kind),
    listQAReports: (projectId, limit) => limit === undefined
      ? deps.qualityAssurance.listReports(projectId)
      : deps.qualityAssurance.listReports(projectId, limit),
    getApprovalByProject: (projectId) => deps.approvals.getApprovalByProject(projectId),
    initiateApproval: (input) => deps.approvals.initiateApproval(input),
    transition: (input) => deps.approvals.transition(input),
    finalizeExport: (approvalId, actor, options) => deps.approvals.finalizeExport(approvalId, actor, options),
    getJob: (jobId) => deps.resourceManager.jobStateManager.getJob(jobId),
    completeApprovedJob: (jobId) => deps.resourceManager.completeApprovedJob(jobId),
    submitJob: (input) => deps.resourceManager.submitJob(input),
    dispatchJob: (jobId, options) => deps.resourceManager.dispatchJob(jobId, options),
  };
}
