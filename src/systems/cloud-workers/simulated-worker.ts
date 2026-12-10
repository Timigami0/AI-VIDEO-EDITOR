import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeResolvePath } from '../../core/security/path-guard.ts';
import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import {
  buildFFmpegArgs,
  buildFFmpegRenderPlan,
  type FFmpegMediaInfo,
} from './ffmpeg-instruction-parser.ts';
import type {
  AvailabilityReport,
  ProviderDescriptor,
  WorkerAdapter,
  WorkerJobContract,
  WorkerResultContract,
} from './contracts.ts';

interface ProcessResult {
  stdout: string;
  stderr: string;
}

function runProcess(executable: string, args: string[]): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `${executable} exited with code ${String(code)}`));
    });
  });
}

/** Reads source duration and audio presence so time-based and audio filters can be applied safely. */
async function probeMedia(inputPath: string): Promise<FFmpegMediaInfo> {
  try {
    const { stdout } = await runProcess('ffprobe', [
      '-v', 'error', '-show_format', '-show_streams', '-of', 'json', inputPath,
    ]);
    const document = JSON.parse(stdout) as {
      streams?: Array<{ codec_type?: string }>;
      format?: { duration?: string };
    };
    const duration = Number(document.format?.duration ?? Number.NaN);
    const hasAudio = (document.streams ?? []).some((stream) => stream.codec_type === 'audio');
    return { durationSec: Number.isFinite(duration) ? duration : null, hasAudio };
  } catch {
    return { durationSec: null, hasAudio: false };
  }
}

async function renderLocalVideo(
  inputPath: string,
  jobId: string,
  instructions: Record<string, unknown>,
): Promise<{ path: string; content: Buffer }> {
  const outputDirectory = path.resolve(process.cwd(), 'outputs');
  await fs.mkdir(outputDirectory, { recursive: true });
  const outputPath = path.join(outputDirectory, `${jobId}.mp4`);
  const instruction = typeof instructions.instruction === 'string' ? instructions.instruction : '';
  const plan = buildFFmpegRenderPlan(instruction);
  const media = await probeMedia(inputPath);
  const args = buildFFmpegArgs({ plan, inputPath, outputPath, media });
  await runProcess('ffmpeg', args);
  return { path: outputPath, content: await fs.readFile(outputPath) };
}

export type SimulatedStageHandler = (
  stageName: string,
  contract: WorkerJobContract,
) => Promise<{
  interruptAfterStage?: boolean;
  failReason?: string;
  producedAsset?: {
    kind: string;
    fileName: string;
    mimeType: string;
    content: Buffer;
    metadata?: Record<string, unknown>;
  };
  cursorPatch?: Record<string, unknown>;
}>;

/**
 * In-process simulated cloud worker adapter for automated testing and offline development.
 * Explicitly marked `isSimulated: true` so it is never mistaken for real cloud execution.
 */
export class SimulatedWorkerAdapter implements WorkerAdapter {
  readonly descriptor: ProviderDescriptor;
  private readonly activeWorkers = new Map<string, string>();
  private readonly stageHandler: SimulatedStageHandler;
  private readonly assetRoot: string | undefined;
  private ffmpegRenderingEnabled: boolean;
  private available = true;
  readonly executedStageLog: Array<{ jobId: string; workerId: string; stageName: string }> = [];

  constructor(options?: {
    id?: string;
    name?: string;
    capabilities?: string[];
    stageHandler?: SimulatedStageHandler;
    assetRoot?: string;
    ffmpegRenderingEnabled?: boolean;
  }) {
    this.assetRoot = options?.assetRoot;
    this.ffmpegRenderingEnabled = options?.ffmpegRenderingEnabled ?? false;
    this.descriptor = {
      id: options?.id ?? 'simulated-worker-local',
      name: options?.name ?? 'Simulated Cloud Worker (Test Double)',
      kind: 'worker_compute',
      costTier: 'free',
      executionMode: 'simulated',
      isSimulated: true,
      capabilities: options?.capabilities ?? ['cpu', 'gpu_simulated', 'ffmpeg_sim', 'whisper_sim'],
      softwareVersions: {
        ffmpeg: '7.0-sim',
        whisper: '3.0-sim',
        hyperframes: '0.1-sim',
      },
      knownLimits: [
        {
          metric: 'concurrent_workers',
          limitAmount: 2,
          confidence: 'known',
          notes: 'Simulated local test cap',
        },
      ],
    };

    this.stageHandler =
      options?.stageHandler ??
      (async (stageName, contract) => {
        if (stageName === 'render_preview' && this.ffmpegRenderingEnabled && this.assetRoot) {
          const source = contract.inputAssets.find((asset) => asset.kind === 'original_video' && asset.storageBackend === 'local_fs');
          if (source) {
            const sourcePath = safeResolvePath(this.assetRoot, source.storageRef);
            try {
              const stat = await fs.stat(sourcePath);
              if (stat.isFile() && stat.size > 0) {
                const rendered = await renderLocalVideo(sourcePath, contract.jobId, contract.instructions);
                return {
                  producedAsset: {
                    kind: 'preview_video',
                    fileName: path.basename(rendered.path),
                    mimeType: 'video/mp4',
                    content: rendered.content,
                    metadata: { renderedWith: 'ffmpeg' },
                  },
                  cursorPatch: { [`completed_${stageName}`]: true, renderedWith: 'ffmpeg' },
                };
              }
            } catch (error) {
              return { failReason: `Local ffmpeg render failed: ${error instanceof Error ? error.message : String(error)}` };
            }
          }
        }
        const payload = Buffer.from(
          JSON.stringify({ simulated: true, jobId: contract.jobId, stageName }),
        );
        return {
          producedAsset: {
            kind: 'intermediate_render',
            fileName: `${stageName}.json`,
            mimeType: 'application/json',
            content: payload,
          },
          cursorPatch: { [`completed_${stageName}`]: true },
        };
      });
  }

  setAvailable(isAvailable: boolean): void {
    this.available = isAvailable;
  }

  enableFFmpegRendering(): void {
    this.ffmpegRenderingEnabled = true;
  }

  async checkAvailability(): Promise<AvailabilityReport> {
    return {
      providerId: this.descriptor.id,
      status: this.available ? 'available' : 'unavailable',
      evidenceSource: 'simulated-in-memory-state',
      checkedAt: nowIso(),
      ...(this.available ? {} : { reason: 'Simulated unavailability enabled for test' }),
    };
  }

  async allocateWorker(jobId: string): Promise<string> {
    const workerId = createId('simw');
    this.activeWorkers.set(workerId, jobId);
    return workerId;
  }

  async executeJob(workerId: string, contract: WorkerJobContract): Promise<WorkerResultContract> {
    if (!this.activeWorkers.has(workerId)) {
      throw new Error(`Worker not allocated: ${workerId}`);
    }

    const completedStages = [...(contract.checkpoint?.completedStages ?? [])];
    const producedAssets: WorkerResultContract['producedAssets'] = [];
    const logs: string[] = [];
    let cursorState: Record<string, unknown> = {
      ...(contract.checkpoint?.cursorState ?? {}),
    };
    let lastStage = contract.checkpoint?.stageName ?? '';

    for (const stageName of contract.stagesToRun) {
      this.executedStageLog.push({ jobId: contract.jobId, workerId, stageName });
      logs.push(`[SIMULATED:${workerId}] Running stage "${stageName}"`);
      const outcome = await this.stageHandler(stageName, contract);

      if (outcome.failReason) {
        return {
          schemaVersion: SCHEMA_VERSION,
          jobId: contract.jobId,
          workerId,
          providerId: this.descriptor.id,
          status: 'failed',
          completedStages,
          producedAssets,
          checkpoint: lastStage
            ? {
                stageName: lastStage,
                completedStages,
                intermediateAssetIds: contract.checkpoint?.intermediateAssetIds ?? [],
                cursorState,
              }
            : null,
          logs,
          resourceUsage: { wallSeconds: 0.1, gpuSeconds: 0, isEstimated: true },
          error: { code: 'SIMULATED_STAGE_FAILURE', message: outcome.failReason },
        };
      }

      if (outcome.producedAsset) {
        const buf = outcome.producedAsset.content;
        producedAssets.push({
          kind: outcome.producedAsset.kind,
          fileName: outcome.producedAsset.fileName,
          mimeType: outcome.producedAsset.mimeType,
          contentBase64: buf.toString('base64'),
          contentHash: createHash('sha256').update(buf).digest('hex'),
          sizeBytes: buf.byteLength,
          metadata: {
            stageName,
            simulated: outcome.producedAsset.metadata?.renderedWith !== 'ffmpeg',
            ...(outcome.producedAsset.metadata ?? {}),
          },
        });
      }

      if (outcome.cursorPatch) {
        cursorState = { ...cursorState, ...outcome.cursorPatch };
      }

      completedStages.push(stageName);
      lastStage = stageName;

      if (outcome.interruptAfterStage) {
        logs.push(`[SIMULATED:${workerId}] Interrupted after stage "${stageName}"`);
        return {
          schemaVersion: SCHEMA_VERSION,
          jobId: contract.jobId,
          workerId,
          providerId: this.descriptor.id,
          status: 'interrupted',
          completedStages,
          producedAssets,
          checkpoint: {
            stageName,
            completedStages,
            intermediateAssetIds: contract.checkpoint?.intermediateAssetIds ?? [],
            cursorState,
          },
          logs,
          resourceUsage: { wallSeconds: 0.1, gpuSeconds: 0.05, isEstimated: true },
        };
      }
    }

    return {
      schemaVersion: SCHEMA_VERSION,
      jobId: contract.jobId,
      workerId,
      providerId: this.descriptor.id,
      status: 'completed',
      completedStages,
      producedAssets,
      checkpoint: lastStage
        ? {
            stageName: lastStage,
            completedStages,
            intermediateAssetIds: contract.checkpoint?.intermediateAssetIds ?? [],
            cursorState,
          }
        : null,
      logs,
      resourceUsage: { wallSeconds: 0.2, gpuSeconds: 0.1, isEstimated: true },
    };
  }

  async releaseWorker(workerId: string): Promise<void> {
    this.activeWorkers.delete(workerId);
  }

  getActiveWorkerCount(): number {
    return this.activeWorkers.size;
  }
}
