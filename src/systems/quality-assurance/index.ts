export {
  QualityAssuranceService,
  SimulatedQAAdapter,
  type QualityAssurancePorts,
  type QualityAssuranceConfig,
} from './quality-assurance-service.ts';
export type {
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
export { DEFAULT_QA_THRESHOLDS } from './contracts.ts';
export { LocalFFmpegQAAdapter, type MediaToolRunner, type MediaToolResult } from './local-ffmpeg-qa-adapter.ts';