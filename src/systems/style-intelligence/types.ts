export type SubtitleAnimation =
  | 'none'
  | 'active_word_color'
  | 'word_pop'
  | 'fade_in_word_pop';

export type SubtitleAlignment = 'bottom_center_safe' | 'center_band' | 'top_safe';
export type CuttingFrequency = 'low' | 'moderate' | 'high';
export type ZoomIntensity = 'none' | 'subtle' | 'moderate' | 'aggressive';
export type TransitionStyle = 'hard_cut' | 'crossfade' | 'zoom_cut';
export type ColorTreatment = 'natural' | 'warm_vibrant' | 'high_contrast' | 'cinematic';
export type BackgroundMusicMode = 'none' | 'subtle_bed' | 'ducked';
export type AspectRatio = '9:16' | '16:9' | '1:1' | '4:5';
export type CompositionLayoutMode = 'single_frame_full' | 'split_stack' | 'blur_pillarbox';

export interface SubtitleStyleConfig {
  enabled: boolean;
  fontFamily: string;
  fontSize: number;
  baseColor: string;
  activeWordColor: string;
  outlineColor: string;
  outlineWidthPx: number;
  shadowOpacity: number;
  positionVerticalPct: number;
  alignment: SubtitleAlignment;
  animation: SubtitleAnimation;
  wordsPerSegment: number;
  maxCharsPerLine: number;
  pauseBreakSeconds: number;
  captionLeadSeconds: number;
  fadeInSeconds: number;
  censorProfanity: boolean;
  stretchFillers: boolean;
}

export interface PacingStyleConfig {
  cuttingFrequency: CuttingFrequency;
  targetClipSeconds: number;
  sentenceBoundaryExtensionSeconds: number;
  punchInOnClosingHook: boolean;
  minShotDurationSeconds: number;
}

export interface ZoomStyleConfig {
  intensity: ZoomIntensity;
  closeupCutScale: number;
  smoothZoomEnabled: boolean;
}

export interface TransitionStyleConfig {
  primary: TransitionStyle;
  fadeDurationSeconds: number;
}

export interface ColorStyleConfig {
  treatment: ColorTreatment;
  saturation: number;
  contrast: number;
}

export interface AudioStyleConfig {
  preserveOriginalSpeech: boolean;
  backgroundMusicMode: BackgroundMusicMode;
  backgroundMusicGainDb: number;
  normalizeLoudnessLufs: number;
}

export interface CompositionStyleConfig {
  aspectRatio: AspectRatio;
  layoutMode: CompositionLayoutMode;
  autoFaceReframe: boolean;
  autoSwitchOnFlatUi: boolean;
  gameCropWidthRatio: number;
  stackTopHeightPx: number;
  stackGapPx: number;
}

export interface StyleProfile {
  schemaVersion: string;
  id: string;
  version: number;
  name: string;
  description: string;
  source: 'preset_reference_video' | 'preset_stream_clipper' | 'user_custom' | 'learned_reference';
  subtitles: SubtitleStyleConfig;
  pacing: PacingStyleConfig;
  zoom: ZoomStyleConfig;
  transitions: TransitionStyleConfig;
  color: ColorStyleConfig;
  audio: AudioStyleConfig;
  composition: CompositionStyleConfig;
  createdAt: string;
  updatedAt: string;
}

export interface StyleProfilePatch {
  name?: string;
  description?: string;
  subtitles?: Partial<SubtitleStyleConfig>;
  pacing?: Partial<PacingStyleConfig>;
  zoom?: Partial<ZoomStyleConfig>;
  transitions?: Partial<TransitionStyleConfig>;
  color?: Partial<ColorStyleConfig>;
  audio?: Partial<AudioStyleConfig>;
  composition?: Partial<CompositionStyleConfig>;
}
