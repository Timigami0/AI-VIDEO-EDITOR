import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import type { ApprovalState, ApprovalStep, QAErrorPolicy, TransitionResult } from '../approval-workflow/index.ts';
import type { ApprovalWorkflowService } from '../approval-workflow/index.ts';
import type { AssetAndModelRegistry, AssetRecord } from '../registry/index.ts';
import type { QualityAssuranceService } from '../quality-assurance/index.ts';
import type { ResourceManager } from '../resource-manager/index.ts';
import type { EditingStyleService } from '../style-intelligence/index.ts';
import type { JobRecord } from '../resource-manager/index.ts';
import type { AppInterfacePorts, EditingInstructionInput, EditingInstructionResult, ReviewSnapshot, SignOffResult, StartEditingJobInput, StartEditingJobResult } from './contracts.ts';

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

  /**
   * With a job, the approval and QA reports are that job's own. Without one there is no approval
   * and the QA reports are the whole project's.
   */
  getReviewSnapshot(projectId: string, jobId?: string): ReviewSnapshot {
    const approval = jobId ? this.ports.getApprovalByJob(jobId) : null;
    const previews = this.ports.listProjectAssets(projectId, 'preview_video');
    const ownPreviewIds = new Set(previews.filter((asset) => asset.metadata.jobId === jobId).map((asset) => asset.id));
    return {
      projectId,
      approval: approval?.projectId === projectId ? approval : null,
      previews,
      // No limit for a job, so newer reports of other jobs cannot push its own out of the list.
      qaReports: jobId
        ? this.ports.listQAReports(projectId, Number.MAX_SAFE_INTEGER).filter((report) => ownPreviewIds.has(report.targetAssetId))
        : this.ports.listQAReports(projectId),
    };
  }

  async beginApproval(input: { projectId: string; jobId: string; actor: string; qaErrorPolicy?: QAErrorPolicy }): Promise<ApprovalState> {
    if (!input.jobId) throw new Error('A job id is required to begin approval');
    if (this.ports.getJob(input.jobId).projectId !== input.projectId) {
      throw new Error(`Job ${input.jobId} does not belong to project ${input.projectId}`);
    }
    const existing = this.ports.getApprovalByJob(input.jobId);
    if (existing && existing.status !== 'completed') return existing;
    return this.ports.initiateApproval(input);
  }

  transitionApproval(input: { approvalId: string; toStep: ApprovalStep; actor: string; comment?: string }): Promise<TransitionResult> {
    return this.ports.transition(input);
  }

  async signOffExport(approvalId: string, actor: string, jobId: string, options?: { allowQAWarnings?: boolean }): Promise<SignOffResult> {
    const job = this.ports.getJob(jobId);
    if (job.state !== 'AWAITING_APPROVAL') {
      return { success: false, error: `Job is not awaiting approval: ${job.id} (${job.state})` };
    }
    const approval = this.ports.getApproval(approvalId);
    if (!approval || approval.projectId !== job.projectId || approval.jobId !== job.id) {
      return { success: false, error: `Approval ${approvalId} does not match job ${job.id}` };
    }
    // Verified before the approval is finalised, so a job with nothing to export stays reviewable.
    let preview: { asset: AssetRecord; content: Buffer };
    try {
      preview = await this.readJobPreview(job);
    } catch (error) {
      return { success: false, error: `No usable preview for job ${job.id}: ${errorMessage(error)}` };
    }
    const approvalResult = await this.ports.finalizeExport(approvalId, actor, options);
    if (!approvalResult.success) return approvalResult;
    let exportAsset: AssetRecord;
    try {
      exportAsset = await this.ports.registerAsset({
        projectId: job.projectId,
        kind: 'final_export',
        fileName: `${job.id}${extname(preview.asset.storageRef)}`,
        mimeType: preview.asset.mimeType,
        content: preview.content,
        parentAssetId: preview.asset.id,
        metadata: { jobId: job.id, approvalId, approvedBy: actor },
      });
    } catch (error) {
      return {
        success: false,
        error: `Export was not written: ${errorMessage(error)}. Job ${job.id} is still awaiting approval; `
          + `approval ${approvalId} is used up, so a new approval and sign-off are needed`,
      };
    }
    this.ports.completeApprovedJob(jobId);
    return { ...approvalResult, exportAsset };
  }

  /** Returns the single preview produced by this job's stages, with its bytes checked against the recorded hash. */
  private async readJobPreview(job: JobRecord): Promise<{ asset: AssetRecord; content: Buffer }> {
    const previews = job.stages
      .flatMap((stage) => stage.outputAssetIds)
      .map((id) => this.ports.getAsset(id))
      .filter((asset) => asset.kind === 'preview_video' && asset.projectId === job.projectId);
    const [asset] = previews;
    if (!asset || previews.length > 1) throw new Error(`expected one rendered preview, found ${previews.length}`);
    const content = await this.ports.readAssetContent(asset.id);
    if (content.byteLength === 0) throw new Error('the preview file is empty');
    if (createHash('sha256').update(content).digest('hex') !== asset.contentHash) {
      throw new Error('the preview file does not match its recorded hash');
    }
    return { asset, content };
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    getAsset: (assetId) => deps.registry.getAssetById(assetId),
    readAssetContent: (assetId) => deps.registry.readAssetContent(assetId),
    registerAsset: (input) => deps.registry.registerAsset(input),
    listQAReports: (projectId, limit) => limit === undefined
      ? deps.qualityAssurance.listReports(projectId)
      : deps.qualityAssurance.listReports(projectId, limit),
    getApproval: (approvalId) => deps.approvals.getApproval(approvalId),
    getApprovalByJob: (jobId) => deps.approvals.getApprovalByJob(jobId),
    initiateApproval: (input) => deps.approvals.initiateApproval(input),
    transition: (input) => deps.approvals.transition(input),
    finalizeExport: (approvalId, actor, options) => deps.approvals.finalizeExport(approvalId, actor, options),
    getJob: (jobId) => deps.resourceManager.jobStateManager.getJob(jobId),
    completeApprovedJob: (jobId) => deps.resourceManager.completeApprovedJob(jobId),
    submitJob: (input) => deps.resourceManager.submitJob(input),
    dispatchJob: (jobId, options) => deps.resourceManager.dispatchJob(jobId, options),
  };
}
