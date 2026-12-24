import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeResolvePath } from '../../core/security/path-guard.ts';
import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import {
  buildFFmpegArgs,
  buildFFmpegRenderPlan,
  findRenderPlanProblem,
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

function parseSeconds(value: string | undefined): number | null {
  const seconds = Number.parseFloat(value ?? '');
  return Number.isFinite(seconds) ? seconds : null;
}

interface ProbedStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  start_time?: string;
  duration?: string;
  disposition?: { attached_pic?: number };
}

/** Codecs whose encoder priming can decode as a silent first frame, and whose last frame can be padding. */
const PADDED_CODECS = new Set(['aac', 'mp3']);

/** Start, end and last packet start of one stream from its packets, for containers that store no stream duration (e.g. Matroska). */
async function measureStream(inputPath: string, index: number): Promise<{ start: number; end: number; last: number } | null> {
  const { stdout } = await runProcess('ffprobe', [
    '-v', 'error', '-select_streams', String(index),
    '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', inputPath,
  ]);
  let start = Infinity;
  let end = -Infinity;
  let last = -Infinity;
  for (const line of stdout.split('\n')) {
    const [pts, duration] = line.split(',');
    const time = parseSeconds(pts);
    if (time === null) continue;
    start = Math.min(start, time);
    last = Math.max(last, time);
    end = Math.max(end, time + (parseSeconds(duration) ?? 0));
  }
  return end > start ? { start, end, last } : null;
}

/**
 * Where a late audio stream starts to carry sound, on the stream's own timeline. The decoder already drops
 * priming for some codecs (Opus, Vorbis); for the others the first decoded frame is the priming itself.
 */
async function measureContentStart(inputPath: string, stream: ProbedStream): Promise<number | null> {
  const { stdout } = await runProcess('ffprobe', [
    '-v', 'error', '-select_streams', String(stream.index), '-read_intervals', '%+#5',
    '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', inputPath,
  ]);
  const times = stdout.split('\n').map((line) => parseSeconds(line)).filter((time) => time !== null);
  return times[PADDED_CODECS.has(stream.codec_name ?? '') ? 1 : 0] ?? null;
}

/** Where an audio stream's sound ends, on the stream's own timeline. */
async function measureContentEnd(inputPath: string, stream: ProbedStream): Promise<number | null> {
  const duration = parseSeconds(stream.duration);
  if (duration !== null && duration > 0) return (parseSeconds(stream.start_time) ?? 0) + duration;
  const span = await measureStream(inputPath, stream.index);
  if (!span) return null;
  // Without a stored duration the padding in the last frame cannot be told apart from sound.
  return PADDED_CODECS.has(stream.codec_name ?? '') ? span.last : span.end;
}

/**
 * Reads stream presence and the video stream's own timing, so time-based and audio filters can be applied safely.
 * The container duration is never used: audio may run longer than the video.
 */
async function probeMedia(inputPath: string): Promise<FFmpegMediaInfo> {
  try {
    const { stdout } = await runProcess('ffprobe', [
      '-v', 'error', '-show_format', '-show_streams', '-of', 'json', inputPath,
    ]);
    const document = JSON.parse(stdout) as {
      streams?: ProbedStream[];
      format?: { start_time?: string };
    };
    const streams = document.streams ?? [];
    const audio = streams.filter((stream) => stream.codec_type === 'audio');
    const hasAudio = audio.length > 0;
    // FFmpeg shifts timestamps so that the file, not any one stream, starts at zero.
    const fileStart = parseSeconds(document.format?.start_time) ?? 0;
    // The latest start: which track FFmpeg picks is not known here, and padding an earlier one changes nothing.
    const audioStartSec = Math.max(0, ...audio.map((stream) => (parseSeconds(stream.start_time) ?? 0) - fileStart));
    const contentStarts: number[] = [];
    const contentEnds: number[] = [];
    for (const stream of audio) {
      const start = (parseSeconds(stream.start_time) ?? 0) - fileStart;
      // Only a late track has its priming on the output's timeline.
      const content = start > 0 ? await measureContentStart(inputPath, stream) : null;
      contentStarts.push(content === null ? start : content - fileStart);
      const end = await measureContentEnd(inputPath, stream);
      if (end !== null) contentEnds.push(end - fileStart);
    }
    const audioContentStartSec = Math.max(0, ...contentStarts);
    const audioEndSec = contentEnds.length > 0 ? Math.max(...contentEnds) : undefined;
    const video = streams.find((stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1);
    if (!video) return { durationSec: null, hasAudio, hasVideo: false };
    const start = parseSeconds(video.start_time) ?? 0;
    const duration = parseSeconds(video.duration);
    const span = duration !== null && duration > 0
      ? { start, end: start + duration }
      : await measureStream(inputPath, video.index);
    return {
      durationSec: span ? span.end - fileStart : null,
      videoStartSec: span ? Math.max(0, span.start - fileStart) : 0,
      audioStartSec,
      audioContentStartSec,
      ...(audioEndSec === undefined ? {} : { audioEndSec }),
      hasAudio,
      hasVideo: true,
    };
  } catch {
    return { durationSec: null, hasAudio: false, hasVideo: false };
  }
}

/**
 * Whether the first video (`v`) or audio (`a`) stream of a file has at least one decodable frame.
 * Reads several packets because the first AAC packet is encoder padding that decodes to nothing.
 */
async function hasFrame(filePath: string, stream: 'v' | 'a'): Promise<boolean> {
  try {
    const { stdout } = await runProcess('ffprobe', [
      '-v', 'error', '-select_streams', `${stream}:0`, '-read_intervals', '%+#20',
      '-show_entries', 'frame=media_type', '-of', 'csv=p=0', filePath,
    ]);
    return stdout.trim() !== '';
  } catch {
    return false;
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
  const problem = findRenderPlanProblem(plan, media);
  if (problem) throw new Error(problem);
  const args = buildFFmpegArgs({ plan, inputPath, outputPath, media });
  try {
    await runProcess('ffmpeg', args);
    // FFmpeg exits 0 even when a trim leaves nothing to encode.
    if (!(await hasFrame(outputPath, 'v'))) throw new Error('The render produced no video frame.');
    if (plan.volumeFilter && !(await hasFrame(outputPath, 'a'))) {
      throw new Error('Cannot change volume: the render contains no audio.');
    }
    return { path: outputPath, content: await fs.readFile(outputPath) };
  } catch (error) {
    await fs.rm(outputPath, { force: true });
    throw error;
  }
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
        // With rendering enabled, a preview is either really rendered or the job fails: never simulated.
        if (stageName === 'render_preview' && this.ffmpegRenderingEnabled) {
          const source = contract.inputAssets.find((asset) => asset.kind === 'original_video' && asset.storageBackend === 'local_fs');
          const sourcePath = source && this.assetRoot ? safeResolvePath(this.assetRoot, source.storageRef) : null;
          try {
            const stat = sourcePath ? await fs.stat(sourcePath) : null;
            if (!sourcePath || !stat?.isFile() || stat.size === 0) {
              throw new Error('No non-empty local video source is available to render.');
            }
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
          } catch (error) {
            return { failReason: `Local ffmpeg render failed: ${error instanceof Error ? error.message : String(error)}` };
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
