import { SCHEMA_VERSION } from '../../core/types/common.ts';
import type { StyleProfile } from './types.ts';

/**
 * Default vertical talking-head profile seeded directly from the inspected
 * `references/reference-videos/editing-reference1.mp4` and `editing-reference2.mp4`.
 */
export const REFERENCE_TALKING_HEAD_PRESET: Omit<StyleProfile, 'createdAt' | 'updatedAt'> = {
  schemaVersion: SCHEMA_VERSION,
  id: 'style-talking-head-yellow-highlight',
  version: 1,
  name: 'Talking Head — Yellow Word Highlight (Reference)',
  description:
    'Vertical 9:16 single-frame talking-head preset with 2-4 word bold white captions, dark outline, yellow active-word highlighting, clean direct speech audio, and optional closing punch-in cut.',
  source: 'preset_reference_video',
  subtitles: {
    enabled: true,
    fontFamily: 'Barlow Bold',
    fontSize: 64,
    baseColor: '#FFFFFF',
    activeWordColor: '#F5D033',
    outlineColor: '#000000',
    outlineWidthPx: 4,
    shadowOpacity: 0.4,
    positionVerticalPct: 72,
    alignment: 'bottom_center_safe',
    animation: 'active_word_color',
    wordsPerSegment: 4,
    maxCharsPerLine: 28,
    pauseBreakSeconds: 0.35,
    captionLeadSeconds: 0.1,
    fadeInSeconds: 0.0,
    censorProfanity: false,
    stretchFillers: false,
  },
  pacing: {
    cuttingFrequency: 'low',
    targetClipSeconds: 15,
    sentenceBoundaryExtensionSeconds: 5,
    punchInOnClosingHook: true,
    minShotDurationSeconds: 1.5,
  },
  zoom: {
    intensity: 'none',
    closeupCutScale: 1.15,
    smoothZoomEnabled: false,
  },
  transitions: {
    primary: 'hard_cut',
    fadeDurationSeconds: 0.0,
  },
  color: {
    treatment: 'natural',
    saturation: 1.0,
    contrast: 1.0,
  },
  audio: {
    preserveOriginalSpeech: true,
    backgroundMusicMode: 'none',
    backgroundMusicGainDb: -24,
    normalizeLoudnessLufs: -16,
  },
  composition: {
    aspectRatio: '9:16',
    layoutMode: 'single_frame_full',
    autoFaceReframe: true,
    autoSwitchOnFlatUi: false,
    gameCropWidthRatio: 1.0,
    stackTopHeightPx: 0,
    stackGapPx: 0,
  },
};

/**
 * Optional split-stack preset informed by the audited `stream-clipper-v3` layout
 * for screen-share / gameplay + facecam videos (generalized and parameterized).
 */
export const SPLIT_STACK_PRESET: Omit<StyleProfile, 'createdAt' | 'updatedAt'> = {
  schemaVersion: SCHEMA_VERSION,
  id: 'style-split-stack-screen-and-speaker',
  version: 1,
  name: 'Split Stack — Screen Top + Speaker Bottom',
  description:
    'Vertical 9:16 split-stack preset with screen/gameplay on top, center caption band with teal word-pop subtitles, face-tracked speaker below, and automatic full-frame UI switch.',
  source: 'preset_stream_clipper',
  subtitles: {
    enabled: true,
    fontFamily: 'Barlow Bold',
    fontSize: 64,
    baseColor: '#FFFFFF',
    activeWordColor: '#2EE6C5',
    outlineColor: '#000000',
    outlineWidthPx: 4,
    shadowOpacity: 0.4,
    positionVerticalPct: 48,
    alignment: 'center_band',
    animation: 'fade_in_word_pop',
    wordsPerSegment: 5,
    maxCharsPerLine: 28,
    pauseBreakSeconds: 0.35,
    captionLeadSeconds: 0.15,
    fadeInSeconds: 0.2,
    censorProfanity: true,
    stretchFillers: false,
  },
  pacing: {
    cuttingFrequency: 'moderate',
    targetClipSeconds: 26,
    sentenceBoundaryExtensionSeconds: 10,
    punchInOnClosingHook: false,
    minShotDurationSeconds: 1.0,
  },
  zoom: {
    intensity: 'subtle',
    closeupCutScale: 1.1,
    smoothZoomEnabled: false,
  },
  transitions: {
    primary: 'hard_cut',
    fadeDurationSeconds: 0.0,
  },
  color: {
    treatment: 'natural',
    saturation: 1.0,
    contrast: 1.0,
  },
  audio: {
    preserveOriginalSpeech: true,
    backgroundMusicMode: 'none',
    backgroundMusicGainDb: -24,
    normalizeLoudnessLufs: -16,
  },
  composition: {
    aspectRatio: '9:16',
    layoutMode: 'split_stack',
    autoFaceReframe: true,
    autoSwitchOnFlatUi: true,
    gameCropWidthRatio: 0.88,
    stackTopHeightPx: 806,
    stackGapPx: 250,
  },
};

export const DEFAULT_STYLE_PRESETS = [
  REFERENCE_TALKING_HEAD_PRESET,
  SPLIT_STACK_PRESET,
] as const;
