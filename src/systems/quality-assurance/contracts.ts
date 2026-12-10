import type { AssetKind } from '../registry/index.ts';

export type QASeverity = 'pass' | 'warning' | 'error';

export interface QACheckResult {
  checkId: string;
  name: string;
  severity: QASeverity;
  message: string;
  details?: Record<string, unknown>;
  suggestedCorrection?: string;
}

export interface QualityReport {
  id: string;
  schemaVersion: string;
  projectId: string;
  targetAssetId: string;
  targetAssetKind: AssetKind;
  overallSeverity: QASeverity;
  checks: QACheckResult[];
  summary: {
    passed: number;
    warnings: number;
    errors: number;
  };
  createdAt: string;
}

export interface MediaProbeResult {
  exists: boolean;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  audioChannels: number;
  audioSampleRate: number;
  videoCodec: string;
  audioCodec: string;
  bitrateKbps: number;
  formatName: string;
  isCorrupted: boolean;
  corruptionDetails?: string;
}

export interface BlackFrameCheckResult {
  totalFrames: number;
  blackFrames: number;
  blackFramePercentage: number;
  blackFrameRanges: Array<{ startSec: number; endSec: number }>;
}

export interface AudioLevelCheckResult {
  peakDb: number;
  rmsDb: number;
  clippedSamples: number;
  clippingPercentage: number;
  silentRegions: Array<{ startSec: number; endSec: number; durationSec: number }>;
  totalSilenceSec: number;
  silencePercentage: number;
  analysisNotice?: string;
}

export interface SubtitleCheckResult {
  totalLines: number;
  analysisNotice?: string;
  timingIssues: Array<{
    index: number;
    issue: 'overlap' | 'gap' | 'too_short' | 'too_long' | 'out_of_bounds';
    startSec: number;
    endSec: number;
    expectedStartSec?: number;
    expectedEndSec?: number;
  }>;
  readabilityIssues: Array<{
    index: number;
    issue: 'too_many_chars' | 'too_many_words' | 'low_contrast' | 'font_too_small';
    value: number;
    threshold: number;
  }>;
  positioningIssues: Array<{
    index: number;
    issue: 'out_of_safe_area' | 'overlaps_critical_content';
    details: string;
  }>;
}

export interface VideoSpecCheckResult {
  aspectRatio: {
    expected: string;
    actual: string;
    matches: boolean;
  };
  resolution: {
    expectedWidth: number;
    expectedHeight: number;
    actualWidth: number;
    actualHeight: number;
    meetsMinimum: boolean;
  };
  frameRate: {
    expectedFps: number;
    actualFps: number;
    tolerance: number;
    matches: boolean;
  };
}

export interface RenderingErrorCheckResult {
  droppedFrames: number;
  analysisNotice?: string;
  encodingErrors: string[];
  colorSpaceIssues: string[];
  syncIssues: Array<{ type: 'audio_video' | 'subtitle_video'; offsetSec: number }>;
}

export interface QAThresholds {
  blackFrame: {
    maxPercentage: number;
    minDurationSec: number;
  };
  audioClipping: {
    maxClippingPercentage: number;
    peakDbThreshold: number;
  };
  unwantedSilence: {
    maxSilencePercentage: number;
    minSilenceDurationSec: number;
    silenceThresholdDb: number;
  };
  subtitleTiming: {
    maxGapSec: number;
    minDisplayDurationSec: number;
    maxDisplayDurationSec: number;
    overlapToleranceSec: number;
  };
  subtitleReadability: {
    maxCharsPerLine: number;
    maxWordsPerLine: number;
    minFontSizePx: number;
    minContrastRatio: number;
  };
  subtitlePositioning: {
    safeAreaMarginPercent: number;
  };
  videoSpecs: {
    aspectRatioTolerance: number;
    minWidth: number;
    minHeight: number;
    frameRateTolerance: number;
  };
  rendering: {
    maxDroppedFrames: number;
    maxSyncOffsetSec: number;
  };
}

export const DEFAULT_QA_THRESHOLDS: QAThresholds = {
  blackFrame: {
    maxPercentage: 1.0,
    minDurationSec: 0.5,
  },
  audioClipping: {
    maxClippingPercentage: 0.1,
    peakDbThreshold: -0.5,
  },
  unwantedSilence: {
    maxSilencePercentage: 10.0,
    minSilenceDurationSec: 2.0,
    silenceThresholdDb: -50,
  },
  subtitleTiming: {
    maxGapSec: 1.5,
    minDisplayDurationSec: 0.8,
    maxDisplayDurationSec: 7.0,
    overlapToleranceSec: 0.05,
  },
  subtitleReadability: {
    maxCharsPerLine: 42,
    maxWordsPerLine: 8,
    minFontSizePx: 36,
    minContrastRatio: 4.5,
  },
  subtitlePositioning: {
    safeAreaMarginPercent: 10,
  },
  videoSpecs: {
    aspectRatioTolerance: 0.02,
    minWidth: 720,
    minHeight: 480,
    frameRateTolerance: 0.01,
  },
  rendering: {
    maxDroppedFrames: 0,
    maxSyncOffsetSec: 0.1,
  },
};