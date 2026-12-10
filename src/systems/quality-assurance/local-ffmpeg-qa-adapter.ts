import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeResolvePath } from '../../core/security/path-guard.ts';
import type {
  AudioLevelCheckResult,
  BlackFrameCheckResult,
  MediaProbeResult,
  RenderingErrorCheckResult,
  SubtitleCheckResult,
} from './contracts.ts';
import type { QualityAssurancePorts } from './quality-assurance-service.ts';

export interface MediaToolResult {
  stdout: string;
  stderr: string;
}

export type MediaToolRunner = (executable: string, args: string[]) => Promise<MediaToolResult>;

const runMediaTool: MediaToolRunner = (executable, args) => new Promise((resolve, reject) => {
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

interface FFprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  channels?: number;
  sample_rate?: string;
}

interface FFprobeDocument {
  streams?: FFprobeStream[];
  format?: { duration?: string; size?: string; bit_rate?: string; format_name?: string };
}

function ratio(value: string | undefined): number {
  if (!value) return 0;
  const [numeratorText, denominatorText] = value.split('/');
  const numerator = Number(numeratorText);
  const denominator = Number(denominatorText);
  return Number.isFinite(numerator) && Number.isFinite(denominator) && denominator !== 0
    ? numerator / denominator
    : 0;
}

function matchNumber(text: string, pattern: RegExp, fallback = 0): number {
  const value = text.match(pattern)?.[1];
  const parsed = value === undefined ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function silenceRegions(stderr: string, durationSec: number): AudioLevelCheckResult['silentRegions'] {
  const starts = [...stderr.matchAll(/silence_start:\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const ends = [...stderr.matchAll(/silence_end:\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const regions: AudioLevelCheckResult['silentRegions'] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const startSec = starts[i];
    const endSec = ends[i] ?? durationSec;
    if (startSec !== undefined && endSec !== undefined && endSec >= startSec) {
      regions.push({ startSec, endSec, durationSec: endSec - startSec });
    }
  }
  return regions;
}

export class LocalFFmpegQAAdapter implements QualityAssurancePorts {
  private readonly assetRoot: string;
  private readonly runTool: MediaToolRunner;

  constructor(options: { assetRoot: string; runTool?: MediaToolRunner }) {
    this.assetRoot = path.resolve(options.assetRoot);
    this.runTool = options.runTool ?? runMediaTool;
  }

  private resolve(storageRef: string): string {
    return safeResolvePath(this.assetRoot, storageRef);
  }

  async probeMedia(storageRef: string): Promise<MediaProbeResult> {
    const filePath = this.resolve(storageRef);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch {
      return {
        exists: false, sizeBytes: 0, durationSec: 0, width: 0, height: 0, fps: 0,
        hasAudio: false, audioChannels: 0, audioSampleRate: 0, videoCodec: '', audioCodec: '',
        bitrateKbps: 0, formatName: '', isCorrupted: true, corruptionDetails: 'File is missing',
      };
    }
    if (!stat.isFile()) {
      return {
        exists: false, sizeBytes: 0, durationSec: 0, width: 0, height: 0, fps: 0,
        hasAudio: false, audioChannels: 0, audioSampleRate: 0, videoCodec: '', audioCodec: '',
        bitrateKbps: 0, formatName: '', isCorrupted: true, corruptionDetails: 'Path is not a file',
      };
    }
    try {
      const { stdout } = await this.runTool('ffprobe', [
        '-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath,
      ]);
      const document = JSON.parse(stdout) as FFprobeDocument;
      const streams = document.streams ?? [];
      const video = streams.find((stream) => stream.codec_type === 'video');
      const audio = streams.find((stream) => stream.codec_type === 'audio');
      const durationSec = Number(document.format?.duration ?? 0) || 0;
      const sizeBytes = Number(document.format?.size ?? stat.size) || stat.size;
      return {
        exists: true,
        sizeBytes,
        durationSec,
        width: video?.width ?? 0,
        height: video?.height ?? 0,
        fps: ratio(video?.r_frame_rate),
        hasAudio: audio !== undefined,
        audioChannels: audio?.channels ?? 0,
        audioSampleRate: Number(audio?.sample_rate ?? 0) || 0,
        videoCodec: video?.codec_name ?? '',
        audioCodec: audio?.codec_name ?? '',
        bitrateKbps: (Number(document.format?.bit_rate ?? 0) || 0) / 1000,
        formatName: document.format?.format_name ?? '',
        isCorrupted: !video,
        ...(!video ? { corruptionDetails: 'No decodable video stream found' } : {}),
      };
    } catch (error) {
      return {
        exists: true, sizeBytes: stat.size, durationSec: 0, width: 0, height: 0, fps: 0,
        hasAudio: false, audioChannels: 0, audioSampleRate: 0, videoCodec: '', audioCodec: '',
        bitrateKbps: 0, formatName: path.extname(filePath).slice(1), isCorrupted: true,
        corruptionDetails: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async detectBlackFrames(storageRef: string, durationSec: number, fps: number): Promise<BlackFrameCheckResult> {
    const { stderr } = await this.runTool('ffmpeg', [
      '-hide_banner', '-i', this.resolve(storageRef), '-vf', 'blackdetect=d=0.1:pix_th=0.1',
      '-an', '-f', 'null', '-',
    ]);
    const ranges = [...stderr.matchAll(/black_start:\s*(-?\d+(?:\.\d+)?)\s+black_end:\s*(-?\d+(?:\.\d+)?)/g)]
      .map((match) => ({ startSec: Number(match[1]), endSec: Number(match[2]) }));
    const blackDuration = ranges.reduce((sum, range) => sum + Math.max(0, range.endSec - range.startSec), 0);
    const totalFrames = Math.round(durationSec * fps);
    return {
      totalFrames,
      blackFrames: Math.round(blackDuration * fps),
      blackFramePercentage: durationSec > 0 ? (blackDuration / durationSec) * 100 : 0,
      blackFrameRanges: ranges,
    };
  }

  async analyzeAudioLevels(storageRef: string, durationSec: number): Promise<AudioLevelCheckResult> {
    const filePath = this.resolve(storageRef);
    const streamProbe = await this.runTool('ffprobe', [
      '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'json', filePath,
    ]);
    const audioStreams = (JSON.parse(streamProbe.stdout) as { streams?: unknown[] }).streams ?? [];
    if (audioStreams.length === 0) {
      return {
        peakDb: -100, rmsDb: -100, clippedSamples: 0, clippingPercentage: 0,
        silentRegions: [], totalSilenceSec: 0, silencePercentage: 0,
        analysisNotice: 'No audio stream exists; clipping and audio-level checks could not be measured.',
      };
    }
    const { stderr } = await this.runTool('ffmpeg', [
      '-hide_banner', '-i', this.resolve(storageRef), '-af', 'silencedetect=noise=-50dB:d=0.5,volumedetect,astats=metadata=0:reset=0',
      '-vn', '-f', 'null', '-',
    ]);
    const regions = silenceRegions(stderr, durationSec);
    const totalSilenceSec = regions.reduce((sum, region) => sum + region.durationSec, 0);
    const clippedSamples = matchNumber(stderr, /Number of samples clipped:\s*(\d+)/i);
    const totalSamples = matchNumber(stderr, /Number of samples:\s*(\d+)/i);
    const meanVolume = matchNumber(stderr, /mean_volume:\s*(-?\d+(?:\.\d+)?)/i, -100);
    const peakDb = matchNumber(stderr, /max_volume:\s*(-?\d+(?:\.\d+)?)/i, -100);
    return {
      peakDb,
      rmsDb: meanVolume,
      clippedSamples,
      clippingPercentage: totalSamples > 0 ? (clippedSamples / totalSamples) * 100 : 0,
      silentRegions: regions,
      totalSilenceSec,
      silencePercentage: durationSec > 0 ? (totalSilenceSec / durationSec) * 100 : 0,
    };
  }

  async checkSubtitles(storageRef: string): Promise<SubtitleCheckResult> {
    const { stdout } = await this.runTool('ffprobe', [
      '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name', '-of', 'json', this.resolve(storageRef),
    ]);
    const document = JSON.parse(stdout) as { streams?: Array<{ index?: number; codec_name?: string }> };
    const streams = document.streams ?? [];
    return {
      totalLines: 0,
      ...(streams.length > 0 ? { analysisNotice: 'Subtitle tracks exist, but FFmpeg metadata cannot verify cue timing, readability, or on-screen positioning.' } : {}),
      timingIssues: [],
      readabilityIssues: [],
      positioningIssues: [],
    };
  }

  async checkRenderingErrors(storageRef: string): Promise<RenderingErrorCheckResult> {
    const { stderr } = await this.runTool('ffmpeg', [
      '-hide_banner', '-v', 'warning', '-i', this.resolve(storageRef), '-map', '0:v:0', '-f', 'null', '-',
    ]);
    const encodingErrors = stderr.split(/\r?\n/).filter((line) => /\b(error|invalid|corrupt|failed)\b/i.test(line));
    const droppedFrames = matchNumber(stderr, /dropped\s+(\d+)\s+frames?/i);
    return {
      droppedFrames,
      encodingErrors,
      colorSpaceIssues: [],
      syncIssues: [],
      analysisNotice: 'FFmpeg decode checked for reported errors; dropped-frame counts, color-space correctness, and audio/video synchronization were not independently measured.',
    };
  }
}
