import type { CompositionLayoutMode, ZoomIntensity } from '../style-intelligence/index.ts';

export interface VideoMetadata {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  codec: string;
  bitrateKbps: number;
}

export interface TranscriptWord {
  startSec: number;
  endSec: number;
  text: string;
  confidence?: number;
}

export interface AudioEventScores {
  shout: number;
  laugh: number;
  crowd: number;
  react: number;
}

export interface AudioFeatureChunk {
  startSec: number;
  endSec: number;
  meanDb: number;
  peakDb: number;
  loudnessZ: number;
  peakOffsetSec: number;
  events: AudioEventScores;
}

export type SceneVisualType =
  | 'talking_head'
  | 'gameplay'
  | 'flat_ui_map_menu'
  | 'b_roll'
  | 'unknown';

export interface SceneSegment {
  id: string;
  startSec: number;
  endSec: number;
  visualType: SceneVisualType;
  faceDetected: boolean;
  faceBox?: { cx: number; cy: number; widthRatio: number };
  motionScore: number;
}

export interface HighlightCandidate {
  id: string;
  startSec: number;
  endSec: number;
  peakSec: number;
  score: number;
  tasteScore: number | null;
  blendedScore: number;
  reasons: string[];
  suggestedEndSec: number;
}

export interface VideoSummary {
  overview: string;
  keyTopics: string[];
  dominantVisualType: SceneVisualType;
  speechCoverageRatio: number;
  flatUiRatio: number;
}

export interface VideoAnalysisReport {
  id: string;
  schemaVersion: string;
  projectId: string;
  sourceAssetId: string;
  analyzerMode: 'simulated' | 'worker_real';
  metadata: VideoMetadata;
  audioFeatures: AudioFeatureChunk[];
  transcriptWords: TranscriptWord[];
  scenes: SceneSegment[];
  highlights: HighlightCandidate[];
  summary: VideoSummary;
  createdAt: string;
}

export interface TimelineSegmentPlan {
  segmentId: string;
  sourceStartSec: number;
  sourceEndSec: number;
  layoutMode: CompositionLayoutMode;
  zoomIntensity: ZoomIntensity;
  transitionIn: 'hard_cut' | 'crossfade' | 'zoom_cut';
  captionsEnabled: boolean;
  rationale: string;
}

export interface SubtitleLinePlan {
  startSec: number;
  endSec: number;
  words: TranscriptWord[];
  lineText: string;
}

export interface EditingPlan {
  id: string;
  schemaVersion: string;
  projectId: string;
  analysisId: string;
  styleProfileId: string;
  styleProfileVersion: number;
  userInstructions: string;
  timelineSegments: TimelineSegmentPlan[];
  subtitleTrack: SubtitleLinePlan[];
  suggestedTitle: string;
  multimodalNotes: string[];
  discouragedEffectsAvoided: string[];
  estimatedDurationSec: number;
  requiresHumanApproval: true;
  createdAt: string;
}
