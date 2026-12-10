import type { DatabaseSync } from 'node:sqlite';
import type { AssetAndModelRegistry, AssetRecord } from '../registry/index.ts';
import type { Logger } from '../../core/logging/logger.ts';
import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import type {
  QASeverity,
  QACheckResult,
  QualityReport,
  MediaProbeResult,
  BlackFrameCheckResult,
  AudioLevelCheckResult,
  SubtitleCheckResult,
  VideoSpecCheckResult,
  RenderingErrorCheckResult,
  QAThresholds,
} from './contracts.ts';
import { DEFAULT_QA_THRESHOLDS } from './contracts.ts';
import { LocalFFmpegQAAdapter } from './local-ffmpeg-qa-adapter.ts';

export interface QualityAssurancePorts {
  probeMedia(storageRef: string): Promise<MediaProbeResult>;
  detectBlackFrames(storageRef: string, durationSec: number, fps: number): Promise<BlackFrameCheckResult>;
  analyzeAudioLevels(storageRef: string, durationSec: number): Promise<AudioLevelCheckResult>;
  checkSubtitles(storageRef: string, videoDurationSec: number): Promise<SubtitleCheckResult>;
  checkRenderingErrors(storageRef: string): Promise<RenderingErrorCheckResult>;
}

export class SimulatedQAAdapter implements QualityAssurancePorts {
  private readonly mode = 'simulated' as const;

  async probeMedia(storageRef: string): Promise<MediaProbeResult> {
    return {
      exists: true,
      sizeBytes: 10_000_000,
      durationSec: 60,
      width: 1920,
      height: 1080,
      fps: 30,
      hasAudio: true,
      audioChannels: 2,
      audioSampleRate: 48000,
      videoCodec: 'h264',
      audioCodec: 'aac',
      bitrateKbps: 5000,
      formatName: 'mp4',
      isCorrupted: false,
    };
  }

  async detectBlackFrames(): Promise<BlackFrameCheckResult> {
    return {
      totalFrames: 1800,
      blackFrames: 0,
      blackFramePercentage: 0,
      blackFrameRanges: [],
    };
  }

  async analyzeAudioLevels(): Promise<AudioLevelCheckResult> {
    return {
      peakDb: -20,
      rmsDb: -20,
      clippedSamples: 0,
      clippingPercentage: 0,
      silentRegions: [],
      totalSilenceSec: 0,
      silencePercentage: 0,
    };
  }

  async checkSubtitles(): Promise<SubtitleCheckResult> {
    return {
      totalLines: 50,
      timingIssues: [],
      readabilityIssues: [],
      positioningIssues: [],
    };
  }

  async checkRenderingErrors(): Promise<RenderingErrorCheckResult> {
    return {
      droppedFrames: 0,
      encodingErrors: [],
      colorSpaceIssues: [],
      syncIssues: [],
    };
  }

  get analyzerMode(): string {
    return this.mode;
  }
}

export interface QualityAssuranceConfig {
  thresholds?: Partial<QAThresholds>;
}

function mergeThresholds(overrides?: Partial<QAThresholds>): QAThresholds {
  if (!overrides) return DEFAULT_QA_THRESHOLDS;
  return {
    blackFrame: { ...DEFAULT_QA_THRESHOLDS.blackFrame, ...overrides.blackFrame },
    audioClipping: { ...DEFAULT_QA_THRESHOLDS.audioClipping, ...overrides.audioClipping },
    unwantedSilence: { ...DEFAULT_QA_THRESHOLDS.unwantedSilence, ...overrides.unwantedSilence },
    subtitleTiming: { ...DEFAULT_QA_THRESHOLDS.subtitleTiming, ...overrides.subtitleTiming },
    subtitleReadability: { ...DEFAULT_QA_THRESHOLDS.subtitleReadability, ...overrides.subtitleReadability },
    subtitlePositioning: { ...DEFAULT_QA_THRESHOLDS.subtitlePositioning, ...overrides.subtitlePositioning },
    videoSpecs: { ...DEFAULT_QA_THRESHOLDS.videoSpecs, ...overrides.videoSpecs },
    rendering: { ...DEFAULT_QA_THRESHOLDS.rendering, ...overrides.rendering },
  };
}

function makeCheck(
  checkId: string,
  name: string,
  severity: QASeverity,
  message: string,
  details?: Record<string, unknown>,
  suggestedCorrection?: string,
): QACheckResult {
  const result: QACheckResult = { checkId, name, severity, message };
  if (details !== undefined) result.details = details;
  if (suggestedCorrection !== undefined) result.suggestedCorrection = suggestedCorrection;
  return result;
}

function computeOverallSeverity(checks: QACheckResult[]): QASeverity {
  if (checks.some((c) => c.severity === 'error')) return 'error';
  if (checks.some((c) => c.severity === 'warning')) return 'warning';
  return 'pass';
}

function summarizeChecks(checks: QACheckResult[]) {
  return {
    passed: checks.filter((c) => c.severity === 'pass').length,
    warnings: checks.filter((c) => c.severity === 'warning').length,
    errors: checks.filter((c) => c.severity === 'error').length,
  };
}

export class QualityAssuranceService {
  private readonly db: DatabaseSync;
  private readonly registry: AssetAndModelRegistry;
  private ports: QualityAssurancePorts;
  private readonly logger: Logger;
  private readonly thresholds: QAThresholds;

  constructor(deps: {
    db: DatabaseSync;
    registry: AssetAndModelRegistry;
    ports?: QualityAssurancePorts;
    logger: Logger;
    config?: QualityAssuranceConfig;
  }) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.ports = deps.ports ?? new SimulatedQAAdapter();
    this.logger = deps.logger.child({ system: 'quality-assurance' });
    this.thresholds = mergeThresholds(deps.config?.thresholds);

    this.ensureQualityReportsTable();
  }

  useLocalMediaAnalysis(assetRoot: string): void {
    this.ports = new LocalFFmpegQAAdapter({ assetRoot });
  }

  private ensureQualityReportsTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS quality_reports (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        project_id TEXT NOT NULL,
        target_asset_id TEXT NOT NULL,
        target_asset_kind TEXT NOT NULL,
        overall_severity TEXT NOT NULL,
        checks_json TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_quality_reports_project ON quality_reports(project_id, created_at DESC);
    `);
  }

  async runQualityAssurance(options: {
    projectId: string;
    targetAssetId: string;
    expectedSpecs?: {
      aspectRatio?: string;
      width?: number;
      height?: number;
      fps?: number;
    };
  }): Promise<QualityReport> {
    const asset = this.registry.getAssetById(options.targetAssetId);
    if (!asset) {
      throw new Error(`Asset not found: ${options.targetAssetId}`);
    }

    this.logger.info('Starting quality assurance', {
      projectId: options.projectId,
      assetId: asset.id,
      assetKind: asset.kind,
    });

    const checks: QACheckResult[] = [];

    const probe = await this.ports.probeMedia(asset.storageRef);
    checks.push(...this.checkMediaExistence(probe));
    checks.push(...this.checkCorruptedFile(probe));

    if (probe.exists && !probe.isCorrupted) {
      checks.push(...this.checkBlackFrames(await this.ports.detectBlackFrames(asset.storageRef, probe.durationSec, probe.fps)));
      checks.push(...this.checkAudioLevels(await this.ports.analyzeAudioLevels(asset.storageRef, probe.durationSec)));
      checks.push(...this.checkSubtitles(await this.ports.checkSubtitles(asset.storageRef, probe.durationSec)));
      checks.push(...this.checkVideoSpecs(probe, options.expectedSpecs));
      checks.push(...this.checkRenderingErrors(await this.ports.checkRenderingErrors(asset.storageRef)));
    }

    const overallSeverity = computeOverallSeverity(checks);
    const summary = summarizeChecks(checks);

    const report: QualityReport = {
      id: createId('qar'),
      schemaVersion: SCHEMA_VERSION,
      projectId: options.projectId,
      targetAssetId: asset.id,
      targetAssetKind: asset.kind,
      overallSeverity,
      checks,
      summary,
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO quality_reports (
          id, schema_version, project_id, target_asset_id, target_asset_kind, overall_severity, checks_json, summary_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.id,
        report.schemaVersion,
        report.projectId,
        report.targetAssetId,
        report.targetAssetKind,
        report.overallSeverity,
        JSON.stringify(report.checks),
        JSON.stringify(report.summary),
        report.createdAt,
      );

    await this.registry.registerAsset({
      projectId: options.projectId,
      kind: 'quality_report',
      fileName: `${report.id}_quality_report.json`,
      mimeType: 'application/json',
      content: Buffer.from(JSON.stringify(report, null, 2)),
      metadata: { assetId: asset.id, overallSeverity },
    });

    this.logger.info('Completed quality assurance', {
      reportId: report.id,
      overallSeverity,
      summary,
    });

    return report;
  }

  private checkMediaExistence(probe: MediaProbeResult): QACheckResult[] {
    if (!probe.exists) {
      return [
        makeCheck(
          'media_existence',
          'Media File Existence',
          'error',
          'Media file does not exist or is not accessible',
          { storageRef: 'unknown' },
          'Verify the file path and ensure the asset was uploaded correctly',
        ),
      ];
    }
    return [
      makeCheck(
        'media_existence',
        'Media File Existence',
        'pass',
        'Media file exists and is accessible',
        { sizeBytes: probe.sizeBytes },
      ),
    ];
  }

  private checkCorruptedFile(probe: MediaProbeResult): QACheckResult[] {
    if (probe.isCorrupted) {
      return [
        makeCheck(
          'corrupted_file',
          'File Corruption Check',
          'error',
          `Media file appears corrupted: ${probe.corruptionDetails ?? 'unknown corruption'}`,
          { corruptionDetails: probe.corruptionDetails },
          'Re-encode the source file or obtain a clean copy',
        ),
      ];
    }
    return [
      makeCheck(
        'corrupted_file',
        'File Corruption Check',
        'pass',
        'No corruption detected in media file',
        { formatName: probe.formatName },
      ),
    ];
  }

  private checkBlackFrames(result: BlackFrameCheckResult): QACheckResult[] {
    const { maxPercentage, minDurationSec } = this.thresholds.blackFrame;
    const percentage = result.blackFramePercentage;

    if (percentage > maxPercentage) {
      return [
        makeCheck(
          'black_frames',
          'Black Frame Detection',
          'error',
          `Excessive black frames detected: ${percentage.toFixed(2)}% (max allowed: ${maxPercentage}%)`,
          { ...result, threshold: maxPercentage },
          'Remove or replace black frame segments; investigate source material or encoding issues',
        ),
      ];
    }
    if (percentage > 0) {
      return [
        makeCheck(
          'black_frames',
          'Black Frame Detection',
          'warning',
          `Some black frames detected: ${percentage.toFixed(2)}%`,
          { ...result, threshold: maxPercentage },
          'Review black frame ranges; may be intentional (transitions) or indicate issues',
        ),
      ];
    }
    return [
      makeCheck(
        'black_frames',
        'Black Frame Detection',
        'pass',
        'No black frames detected',
        { totalFrames: result.totalFrames },
      ),
    ];
  }

  private checkAudioLevels(result: AudioLevelCheckResult): QACheckResult[] {
    if (result.analysisNotice) {
      return [
        makeCheck('audio_clipping', 'Audio Analysis', 'warning', result.analysisNotice),
        makeCheck('unwanted_silence', 'Audio Analysis', 'warning', result.analysisNotice),
      ];
    }
    const checks: QACheckResult[] = [];
    const { maxClippingPercentage, peakDbThreshold } = this.thresholds.audioClipping;
    const { maxSilencePercentage, minSilenceDurationSec, silenceThresholdDb } = this.thresholds.unwantedSilence;

    if (result.clippingPercentage === 0 && result.peakDb <= -0.1) {
      checks.push(
        makeCheck(
          'audio_clipping',
          'Audio Clipping Check',
          'pass',
          'No audio clipping detected; peak level retains at least 0.1 dB of headroom',
          { peakDb: result.peakDb, rmsDb: result.rmsDb, clippingPercentage: result.clippingPercentage },
        ),
      );
    } else if (result.clippingPercentage > maxClippingPercentage || result.peakDb > peakDbThreshold) {
      checks.push(
        makeCheck(
          'audio_clipping',
          'Audio Clipping Check',
          'error',
          `Audio clipping detected: ${result.clippingPercentage.toFixed(3)}% clipped, peak ${result.peakDb.toFixed(1)} dB (threshold: ${peakDbThreshold} dB)`,
          { ...result, thresholds: { maxClippingPercentage, peakDbThreshold } },
          'Reduce gain/normalize audio; apply limiter before export; re-record if source is clipped',
        ),
      );
    } else if (result.clippingPercentage > 0 || result.peakDb > peakDbThreshold - 3) {
      checks.push(
        makeCheck(
          'audio_clipping',
          'Audio Clipping Check',
          'warning',
          `Audio approaching clipping: ${result.clippingPercentage.toFixed(3)}% clipped, peak ${result.peakDb.toFixed(1)} dB`,
          { ...result, thresholds: { maxClippingPercentage, peakDbThreshold } },
          'Monitor levels; consider slight gain reduction',
        ),
      );
    } else {
      checks.push(
        makeCheck(
          'audio_clipping',
          'Audio Clipping Check',
          'pass',
          'No audio clipping detected',
          { peakDb: result.peakDb, rmsDb: result.rmsDb },
        ),
      );
    }

    if (result.silencePercentage > maxSilencePercentage) {
      checks.push(
        makeCheck(
          'unwanted_silence',
          'Unwanted Silence Check',
          'error',
          `Excessive silence detected: ${result.silencePercentage.toFixed(1)}% (${result.totalSilenceSec.toFixed(1)}s) of duration (max allowed: ${maxSilencePercentage}%)`,
          { ...result, thresholds: { maxSilencePercentage, minSilenceDurationSec, silenceThresholdDb } },
          'Trim leading/trailing silence; remove extended pauses; check for muted audio tracks',
        ),
      );
    } else if (result.silencePercentage > maxSilencePercentage / 2) {
      checks.push(
        makeCheck(
          'unwanted_silence',
          'Unwanted Silence Check',
          'warning',
          `Moderate silence detected: ${result.silencePercentage.toFixed(1)}% (${result.totalSilenceSec.toFixed(1)}s)`,
          { ...result, thresholds: { maxSilencePercentage, minSilenceDurationSec, silenceThresholdDb } },
          'Review silent regions; may be intentional pauses',
        ),
      );
    } else {
      checks.push(
        makeCheck(
          'unwanted_silence',
          'Unwanted Silence Check',
          'pass',
          'Silence levels within acceptable range',
          { silencePercentage: result.silencePercentage, totalSilenceSec: result.totalSilenceSec },
        ),
      );
    }

    return checks;
  }

  private checkSubtitles(result: SubtitleCheckResult): QACheckResult[] {
    if (result.analysisNotice) {
      return ['subtitle_timing', 'subtitle_readability', 'subtitle_positioning'].map((checkId) =>
        makeCheck(checkId, 'Subtitle Analysis', 'warning', result.analysisNotice!),
      );
    }
    const checks: QACheckResult[] = [];
    const { maxGapSec, minDisplayDurationSec, maxDisplayDurationSec, overlapToleranceSec } =
      this.thresholds.subtitleTiming;
    const { maxCharsPerLine, maxWordsPerLine, minFontSizePx, minContrastRatio } =
      this.thresholds.subtitleReadability;
    const { safeAreaMarginPercent } = this.thresholds.subtitlePositioning;

    if (result.timingIssues.length > 0) {
      const errors = result.timingIssues.filter((i) => i.issue === 'overlap' || i.issue === 'out_of_bounds');
      const warnings = result.timingIssues.filter((i) => i.issue === 'gap' || i.issue === 'too_short' || i.issue === 'too_long');

      if (errors.length > 0) {
        checks.push(
          makeCheck(
            'subtitle_timing',
            'Subtitle Timing Check',
            'error',
            `${errors.length} subtitle timing error(s): overlaps or out-of-bounds cues`,
            { issues: errors, thresholds: { maxGapSec, minDisplayDurationSec, maxDisplayDurationSec, overlapToleranceSec } },
            'Fix overlapping cues; ensure all cues within video bounds; adjust timing in subtitle editor',
          ),
        );
      }
      if (warnings.length > 0) {
        checks.push(
          makeCheck(
            'subtitle_timing',
            'Subtitle Timing Check',
            'warning',
            `${warnings.length} subtitle timing warning(s): gaps or duration issues`,
            { issues: warnings, thresholds: { maxGapSec, minDisplayDurationSec, maxDisplayDurationSec, overlapToleranceSec } },
            'Adjust cue timings to eliminate gaps; ensure display duration within readable range',
          ),
        );
      }
    } else {
      checks.push(
        makeCheck(
          'subtitle_timing',
          'Subtitle Timing Check',
          'pass',
          'All subtitle cues have valid timing',
          { totalLines: result.totalLines },
        ),
      );
    }

    if (result.readabilityIssues.length > 0) {
      const errors = result.readabilityIssues.filter(
        (i) => i.issue === 'too_many_chars' || i.issue === 'too_many_words',
      );
      const warnings = result.readabilityIssues.filter(
        (i) => i.issue === 'low_contrast' || i.issue === 'font_too_small',
      );

      if (errors.length > 0) {
        checks.push(
          makeCheck(
            'subtitle_readability',
            'Subtitle Readability Check',
            'error',
            `${errors.length} subtitle readability error(s): exceeds character/word limits`,
            { issues: errors, thresholds: { maxCharsPerLine, maxWordsPerLine } },
            'Split long lines; reduce words per line; follow 42 chars / 8 words guideline',
          ),
        );
      }
      if (warnings.length > 0) {
        checks.push(
          makeCheck(
            'subtitle_readability',
            'Subtitle Readability Check',
            'warning',
            `${warnings.length} subtitle readability warning(s): contrast or font size issues`,
            { issues: warnings, thresholds: { minFontSizePx, minContrastRatio } },
            'Increase font size; improve contrast ratio (use outline/shadow)',
          ),
        );
      }
    } else {
      checks.push(
        makeCheck(
          'subtitle_readability',
          'Subtitle Readability Check',
          'pass',
          'Subtitle readability within guidelines',
          { totalLines: result.totalLines },
        ),
      );
    }

    if (result.positioningIssues.length > 0) {
      checks.push(
        makeCheck(
          'subtitle_positioning',
          'Subtitle Positioning Check',
          'error',
          `${result.positioningIssues.length} subtitle positioning error(s): outside safe area or overlapping content`,
          { issues: result.positioningIssues, threshold: safeAreaMarginPercent },
          'Move subtitles within safe area (10% margin); avoid overlapping critical visual content',
        ),
      );
    } else {
      checks.push(
        makeCheck(
          'subtitle_positioning',
          'Subtitle Positioning Check',
          'pass',
          'Subtitle positioning within safe area',
          { totalLines: result.totalLines, safeAreaMarginPercent },
        ),
      );
    }

    return checks;
  }

  private checkVideoSpecs(
    probe: MediaProbeResult,
    expectedSpecs?: QualityAssuranceService['runQualityAssurance']['prototype']['options']['expectedSpecs'],
  ): QACheckResult[] {
    const checks: QACheckResult[] = [];
    const { aspectRatioTolerance, minWidth, minHeight, frameRateTolerance } = this.thresholds.videoSpecs;

    if (expectedSpecs?.aspectRatio) {
      const actualRatio = probe.width / probe.height;
      const expectedParts = expectedSpecs.aspectRatio.split(':').map(Number);
      const expectedRatio = expectedParts[0] / expectedParts[1];
      const matches = Math.abs(actualRatio - expectedRatio) <= aspectRatioTolerance;

      if (!matches) {
        checks.push(
          makeCheck(
            'aspect_ratio',
            'Aspect Ratio Check',
            'error',
            `Aspect ratio mismatch: expected ${expectedSpecs.aspectRatio} (${expectedRatio.toFixed(3)}), got ${probe.width}:${probe.height} (${actualRatio.toFixed(3)})`,
            { expected: expectedSpecs.aspectRatio, actual: `${probe.width}:${probe.height}`, tolerance: aspectRatioTolerance },
            'Re-encode with correct aspect ratio; add letterbox/pillarbox if intentional',
          ),
        );
      } else {
        checks.push(
          makeCheck(
            'aspect_ratio',
            'Aspect Ratio Check',
            'pass',
            `Aspect ratio matches: ${expectedSpecs.aspectRatio}`,
            { expected: expectedSpecs.aspectRatio, actual: `${probe.width}:${probe.height}` },
          ),
        );
      }
    }

    if (expectedSpecs?.width && expectedSpecs?.height) {
      const meetsMin = probe.width >= minWidth && probe.height >= minHeight;
      const exactMatch = probe.width === expectedSpecs.width && probe.height === expectedSpecs.height;

      if (!exactMatch) {
        checks.push(
          makeCheck(
            'resolution',
            'Resolution Check',
            'error',
            `Resolution mismatch: expected ${expectedSpecs.width}x${expectedSpecs.height}, got ${probe.width}x${probe.height}`,
            { expected: `${expectedSpecs.width}x${expectedSpecs.height}`, actual: `${probe.width}x${probe.height}`, meetsMinimum: meetsMin },
            'Re-encode at target resolution; upscale/downscale with quality-preserving filters',
          ),
        );
      } else if (!meetsMin) {
        checks.push(
          makeCheck(
            'resolution',
            'Resolution Check',
            'warning',
            `Resolution below recommended minimum: ${probe.width}x${probe.height} (min ${minWidth}x${minHeight})`,
            { expected: `${expectedSpecs.width}x${expectedSpecs.height}`, actual: `${probe.width}x${probe.height}`, meetsMinimum: meetsMin },
            'Consider higher resolution source; upscale with AI enhancement if needed',
          ),
        );
      } else {
        checks.push(
          makeCheck(
            'resolution',
            'Resolution Check',
            'pass',
            `Resolution matches: ${probe.width}x${probe.height}`,
            { expected: `${expectedSpecs.width}x${expectedSpecs.height}`, actual: `${probe.width}x${probe.height}` },
          ),
        );
      }
    } else {
      const meetsMin = probe.width >= minWidth && probe.height >= minHeight;
      if (!meetsMin) {
        checks.push(
          makeCheck(
            'resolution',
            'Resolution Check',
            'warning',
            `Resolution below recommended minimum: ${probe.width}x${probe.height} (min ${minWidth}x${minHeight})`,
            { actual: `${probe.width}x${probe.height}`, meetsMinimum: meetsMin },
            'Consider higher resolution source for better quality',
          ),
        );
      } else {
        checks.push(
          makeCheck(
            'resolution',
            'Resolution Check',
            'pass',
            `Resolution acceptable: ${probe.width}x${probe.height}`,
            { actual: `${probe.width}x${probe.height}` },
          ),
        );
      }
    }

    if (expectedSpecs?.fps) {
      const matches = Math.abs(probe.fps - expectedSpecs.fps) <= frameRateTolerance;

      if (!matches) {
        checks.push(
          makeCheck(
            'frame_rate',
            'Frame Rate Check',
            'error',
            `Frame rate mismatch: expected ${expectedSpecs.fps} fps, got ${probe.fps} fps`,
            { expected: expectedSpecs.fps, actual: probe.fps, tolerance: frameRateTolerance },
            'Re-encode at target frame rate; use proper frame interpolation if converting',
          ),
        );
      } else {
        checks.push(
          makeCheck(
            'frame_rate',
            'Frame Rate Check',
            'pass',
            `Frame rate matches: ${probe.fps} fps`,
            { expected: expectedSpecs.fps, actual: probe.fps },
          ),
        );
      }
    }

    return checks;
  }

  private checkRenderingErrors(result: RenderingErrorCheckResult): QACheckResult[] {
    if (result.analysisNotice) {
      return [
        result.encodingErrors.length > 0
          ? makeCheck('encoding_errors', 'Encoding Errors Check', 'error', `${result.encodingErrors.length} decoding/encoding error(s): ${result.encodingErrors.join('; ')}`, { errors: result.encodingErrors })
          : makeCheck('encoding_errors', 'Encoding Errors Check', 'pass', 'FFmpeg decode reported no encoding errors'),
        makeCheck('dropped_frames', 'Dropped Frames Check', 'warning', result.analysisNotice),
        makeCheck('color_space', 'Color Space Check', 'warning', result.analysisNotice),
        makeCheck('sync_issues', 'Synchronization Check', 'warning', result.analysisNotice),
      ];
    }
    const checks: QACheckResult[] = [];
    const { maxDroppedFrames, maxSyncOffsetSec } = this.thresholds.rendering;

    if (result.droppedFrames > maxDroppedFrames) {
      checks.push(
        makeCheck(
          'dropped_frames',
          'Dropped Frames Check',
          'error',
          `${result.droppedFrames} dropped frame(s) detected during rendering`,
          { droppedFrames: result.droppedFrames, threshold: maxDroppedFrames },
          'Re-render with sufficient resources; check for GPU memory pressure or encoder overload',
        ),
      );
    } else {
      checks.push(
        makeCheck(
          'dropped_frames',
          'Dropped Frames Check',
          'pass',
          'No dropped frames detected',
          { droppedFrames: result.droppedFrames },
        ),
      );
    }

    if (result.encodingErrors.length > 0) {
      checks.push(
        makeCheck(
          'encoding_errors',
          'Encoding Errors Check',
          'error',
          `${result.encodingErrors.length} encoding error(s): ${result.encodingErrors.join('; ')}`,
          { errors: result.encodingErrors },
          'Check encoder settings; ensure compatible codec/profile; verify hardware acceleration',
        ),
      );
    } else {
      checks.push(
        makeCheck(
          'encoding_errors',
          'Encoding Errors Check',
          'pass',
          'No encoding errors detected',
          {},
        ),
      );
    }

    if (result.colorSpaceIssues.length > 0) {
      checks.push(
        makeCheck(
          'color_space',
          'Color Space Check',
          'warning',
          `${result.colorSpaceIssues.length} color space issue(s): ${result.colorSpaceIssues.join('; ')}`,
          { issues: result.colorSpaceIssues },
          'Ensure consistent color space (Rec.709/Rec.2020); add color space metadata',
        ),
      );
    } else {
      checks.push(
        makeCheck(
          'color_space',
          'Color Space Check',
          'pass',
          'No color space issues detected',
          {},
        ),
      );
    }

    if (result.syncIssues.length > 0) {
      const errors = result.syncIssues.filter((s) => Math.abs(s.offsetSec) > maxSyncOffsetSec);
      const warnings = result.syncIssues.filter((s) => Math.abs(s.offsetSec) <= maxSyncOffsetSec);

      if (errors.length > 0) {
        checks.push(
          makeCheck(
            'sync_issues',
            'Audio/Video Sync Check',
            'error',
            `${errors.length} sync error(s) exceeding tolerance: ${errors.map((e) => `${e.type} ${e.offsetSec > 0 ? '+' : ''}${e.offsetSec.toFixed(2)}s`).join(', ')}`,
            { issues: errors, threshold: maxSyncOffsetSec },
            'Adjust audio offset in editor; re-mux with correct delay; check for variable frame rate issues',
          ),
        );
      }
      if (warnings.length > 0) {
        checks.push(
          makeCheck(
            'sync_issues',
            'Audio/Video Sync Check',
            'warning',
            `${warnings.length} minor sync issue(s) within tolerance: ${warnings.map((e) => `${e.type} ${e.offsetSec > 0 ? '+' : ''}${e.offsetSec.toFixed(2)}s`).join(', ')}`,
            { issues: warnings, threshold: maxSyncOffsetSec },
            'Monitor; may be imperceptible but consider correction for precision',
          ),
        );
      }
    } else {
      checks.push(
        makeCheck(
          'sync_issues',
          'Audio/Video Sync Check',
          'pass',
          'No sync issues detected',
          {},
        ),
      );
    }

    return checks;
  }

  getReport(reportId: string): QualityReport {
    const row = this.db
      .prepare('SELECT * FROM quality_reports WHERE id = ?')
      .get(reportId) as
      | {
          id: string;
          schema_version: string;
          project_id: string;
          target_asset_id: string;
          target_asset_kind: string;
          overall_severity: QASeverity;
          checks_json: string;
          summary_json: string;
          created_at: string;
        }
      | undefined;
    if (!row) {
      throw new Error(`Quality report not found: ${reportId}`);
    }
    return {
      id: row.id,
      schemaVersion: row.schema_version,
      projectId: row.project_id,
      targetAssetId: row.target_asset_id,
      targetAssetKind: row.target_asset_kind as QualityReport['targetAssetKind'],
      overallSeverity: row.overall_severity,
      checks: JSON.parse(row.checks_json),
      summary: JSON.parse(row.summary_json),
      createdAt: row.created_at,
    };
  }

  listReports(projectId: string, limit = 50): QualityReport[] {
    const rows = this.db
      .prepare('SELECT * FROM quality_reports WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(projectId, limit) as Array<{
        id: string;
        schema_version: string;
        project_id: string;
        target_asset_id: string;
        target_asset_kind: string;
        overall_severity: QASeverity;
        checks_json: string;
        summary_json: string;
        created_at: string;
      }>;
    return rows.map((row) => ({
      id: row.id,
      schemaVersion: row.schema_version,
      projectId: row.project_id,
      targetAssetId: row.target_asset_id,
      targetAssetKind: row.target_asset_kind as QualityReport['targetAssetKind'],
      overallSeverity: row.overall_severity,
      checks: JSON.parse(row.checks_json),
      summary: JSON.parse(row.summary_json),
      createdAt: row.created_at,
    }));
  }
}