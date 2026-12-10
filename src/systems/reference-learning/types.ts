import type {
  AspectRatio,
  BackgroundMusicMode,
  ColorTreatment,
  CompositionLayoutMode,
  CuttingFrequency,
  SubtitleAnimation,
  TransitionStyle,
  ZoomIntensity,
} from '../style-intelligence/index.ts';

export interface ReferenceObservedCharacteristics {
  aspectRatio: AspectRatio;
  layoutMode: CompositionLayoutMode;
  subtitlePresentation: {
    present: boolean;
    typography: string;
    primaryColorHex: string;
    activeHighlightColorHex: string;
    positionVerticalPct: number;
    wordsPerSegment: number;
    animation: SubtitleAnimation;
  };
  shotDuration: {
    averageSeconds: number;
    minSeconds: number;
    maxSeconds: number;
  };
  cuttingPattern: {
    frequency: CuttingFrequency;
    cutsPerMinute: number;
    punchInDetected: boolean;
  };
  zoomPattern: {
    intensity: ZoomIntensity;
    scaleChangeDetected: boolean;
  };
  transitions: TransitionStyle;
  colorCharacteristics: ColorTreatment;
  audioCharacteristics: {
    speechDominant: boolean;
    backgroundMusicMode: BackgroundMusicMode;
    meanLoudnessLufs: number;
  };
  visualRhythm: 'calm_conversational' | 'steady_structured' | 'high_energy_fast';
}

export interface ReferenceAnalysisProfile {
  id: string;
  schemaVersion: string;
  sourceAssetId: string;
  title: string;
  observed: ReferenceObservedCharacteristics;
  matchedStyleProfileId: string | null;
  similarityScore: number | null;
  createdAt: string;
}

export interface StyleComparisonResult {
  styleId: string;
  styleName: string;
  styleVersion: number;
  similarityScore: number;
  matchingDimensions: string[];
  differences: string[];
}

export interface MomentFeatureVector {
  loudnessZ: number;
  shoutScore: number;
  laughScore: number;
  crowdScore: number;
  reactScore: number;
  meanDb: number;
  peakDb: number;
}

export interface FeedbackObservationInput {
  scopeKey: string;
  projectId: string;
  targetId: string;
  targetKind: 'moment' | 'style_preview' | 'edit_plan';
  decision: 'good' | 'bad';
  features?: MomentFeatureVector;
  styleTags?: {
    layoutMode?: CompositionLayoutMode;
    subtitleColor?: string;
    zoomIntensity?: ZoomIntensity;
    effectsUsed?: string[];
  };
  notes?: string;
}

export interface FeedbackObservation extends FeedbackObservationInput {
  id: string;
  createdAt: string;
}

export interface TrainedPreferenceModel {
  id: string;
  schemaVersion: string;
  scopeKey: string;
  trainingMethod: 'l2_logistic_regression_observations_only';
  retainsBaseModelsUntrained: true;
  ok: boolean;
  reason: string;
  sampleCount: number;
  positiveCount: number;
  negativeCount: number;
  cvStrategy: 'loocv' | '5_fold' | 'insufficient_data';
  foldIsolatedNormalization: true;
  cvAccuracy: number;
  majorityBaseline: number;
  blendWeight: number;
  featureNames: string[];
  weights: number[];
  bias: number;
  mu: number[];
  sd: number[];
  discouragedEffects: string[];
  updatedAt: string;
}
