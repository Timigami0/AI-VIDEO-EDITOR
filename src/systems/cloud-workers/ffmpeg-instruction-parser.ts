/**
 * Pure, dependency-free translation of natural-language editing instructions into
 * FFmpeg arguments. All matched rules are combined into a single `-vf` chain and a
 * single `-af` chain so multi-rule prompts execute together in one render pass.
 */

export interface FFmpegRenderPlan {
  /** `-ss` seek offset in seconds; `null` means "start at the beginning". */
  startSeconds: number | null;
  /** `-t` length of source to keep, in seconds and before any speed change; `null` means "keep the remaining source". */
  durationSeconds: number | null;
  /** `scale=W:H` target size; `null` means "keep the source resolution". */
  scale: { width: number; height: number } | null;
  /** Playback rate multiplier; `> 1` is faster, `< 1` is slower, `null` means unchanged. */
  speedFactor: number | null;
  fadeInDurationSec: number | null;
  fadeOutDurationSec: number | null;
  /** Ready-made `volume` filter expression, e.g. `volume=0.7` or `volume=-3dB`. */
  volumeFilter: string | null;
}

export interface FFmpegMediaInfo {
  /** Where the video stream ends, in seconds from the start of the file, or `null` when it could not be probed. */
  durationSec: number | null;
  /** Where the video stream starts, in seconds from the start of the file; `0` when omitted. */
  videoStartSec?: number;
  /** Where the latest-starting audio stream starts, in seconds from the start of the file; `0` when omitted. */
  audioStartSec?: number;
  /** Where the real sound of that stream starts, past any encoder priming; `audioStartSec` when omitted. */
  audioContentStartSec?: number;
  /** Where the audio ends, in seconds from the start of the file; unchecked when omitted. */
  audioEndSec?: number;
  /** Whether the source contains an audio stream. */
  hasAudio: boolean;
  /** Whether the source contains a real video stream; attached cover art does not count. */
  hasVideo: boolean;
}

export interface FFmpegArgsContext {
  plan: FFmpegRenderPlan;
  inputPath: string;
  outputPath: string;
  media: FFmpegMediaInfo;
}

const TIME_TOKEN = String.raw`\d{1,2}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?|\d+(?:\.\d+)?`;
const RANGE_PATTERN = new RegExp(String.raw`\b(?:cut|clip|trim)\s+from\s+(\S+)\s+to\s+(\S+)`, 'i');
const GENERIC_RANGE_PATTERN = new RegExp(String.raw`\bfrom\s+(\S+)\s+to\s+(\S+)`, 'i');
const TRIM_FIRST_PATTERN = /\b(?:trim|cut)\s+the\s+first\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?\b/i;
const TRIM_DURATION_PATTERN = new RegExp(
  String.raw`\btrim\s+(?:to\s+)?(${TIME_TOKEN})\s*(?:s|sec|secs|seconds)?\b`,
  'i',
);
const SCALE_PATTERN = /\b(?:resize|scale)\s+(?:it\s+|the\s+video\s+)?to\s+(\d{2,5})\s*[x×]\s*(\d{2,5})/i;
const SPEED_UP_PATTERN = /\bspeed\s*(?:it\s+)?up\s*(?:by\s*)?(\d+(?:\.\d+)?)\s*x\b/i;
const SLOW_DOWN_PATTERN = /\bslow\s*(?:it\s+)?down\s*(?:by\s*)?(\d+(?:\.\d+)?)\s*x\b/i;
const SLOW_DOWN_TO_PATTERN = /\bslow\s*(?:it\s+)?down\s+to\s+(\d+(?:\.\d+)?)\s*x\b/i;
const FADE_IN_PATTERN = /\bfade[\s-]*in\b(?:\s+(?:over|for|during|in)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?)?/i;
const FADE_OUT_PATTERN = /\bfade[\s-]*out\b(?:\s+(?:over|for|during|in)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)?)?/i;
const REDUCE_VOLUME_PATTERN = /\b(?:reduce|lower|decrease|turn\s+down|drop)\s+(?:the\s+)?volume\b(?:\s+(?:(by|to)\s+|(?=\d+(?:\.\d+)?\s*(?:%|percent|db|decibels?)))(\d+(?:\.\d+)?)\s*(%|percent|db|decibels?))?/i;
const BOOST_VOLUME_PATTERN = /\b(?:increase|boost|raise)\s+(?:the\s+)?volume\b(?:\s+(by|to)\s+(\d+(?:\.\d+)?)\s*(%|percent|db|decibels?))?/i;
const LOUDER_PATTERN = /\blouder\b(?:\s+(by|to)\s+(\d+(?:\.\d+)?)\s*(%|percent|db|decibels?))?/i;

const DEFAULT_FADE_SECONDS = 1;
const DEFAULT_REDUCE_VOLUME_FACTOR = 0.7;
const DEFAULT_BOOST_VOLUME_FACTOR = 1.2;
// Containers round timestamps to the millisecond, so a smaller overlap with the audio is not real.
const TIMESTAMP_PRECISION_SEC = 0.001;

function formatNumber(value: number): string {
  return String(Number(value.toFixed(6)));
}

function stripTimeUnits(token: string): { digits: string; unitSeconds: number } {
  const cleaned = token.trim().toLowerCase().replace(/[,;]+$/, '');
  if (/(?:minutes?|mins?)$/.test(cleaned)) {
    return { digits: cleaned.replace(/(?:minutes?|mins?)$/, ''), unitSeconds: 60 };
  }
  return { digits: cleaned.replace(/(?:seconds?|secs?|s)$/, ''), unitSeconds: 1 };
}

/** Parses `10`, `10s`, `00:01`, or `00:01:30` into seconds. Returns `null` when unparseable. */
export function parseTimeToken(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':');
    if (parts.length > 3) return null;
    let seconds = 0;
    for (const part of parts) {
      const value = Number(part);
      if (!Number.isFinite(value) || value < 0) return null;
      seconds = seconds * 60 + value;
    }
    return seconds;
  }
  const { digits, unitSeconds } = stripTimeUnits(trimmed);
  if (!/^\d+(?:\.\d+)?$/.test(digits)) return null;
  const value = Number(digits);
  if (!Number.isFinite(value) || value < 0) return null;
  return value * unitSeconds;
}

function parseVolumeFilter(
  instruction: string,
): string | null {
  const reduce = instruction.match(REDUCE_VOLUME_PATTERN);
  if (reduce) {
    const mode = reduce[1];
    const amount = reduce[2] === undefined ? null : Number(reduce[2]);
    const unit = (reduce[3] ?? '').toLowerCase();
    if (amount !== null && Number.isFinite(amount)) {
      if (unit.startsWith('d')) {
        return `volume=${formatNumber(-Math.abs(amount))}dB`;
      }
      const factor = mode?.toLowerCase() === 'to' ? amount / 100 : 1 - amount / 100;
      if (factor > 0) return `volume=${formatNumber(factor)}`;
    }
    return `volume=${formatNumber(DEFAULT_REDUCE_VOLUME_FACTOR)}`;
  }

  const boost = instruction.match(BOOST_VOLUME_PATTERN);
  const louder = instruction.match(LOUDER_PATTERN);
  const boostMatch = boost ?? louder;
  if (boostMatch) {
    const mode = boostMatch[1];
    const amount = boostMatch[2] === undefined ? null : Number(boostMatch[2]);
    const unit = (boostMatch[3] ?? '').toLowerCase();
    if (amount !== null && Number.isFinite(amount)) {
      if (unit.startsWith('d')) {
        return `volume=${formatNumber(Math.abs(amount))}dB`;
      }
      const factor = mode?.toLowerCase() === 'to' ? amount / 100 : 1 + amount / 100;
      if (factor > 0) return `volume=${formatNumber(factor)}`;
    }
    return `volume=${formatNumber(DEFAULT_BOOST_VOLUME_FACTOR)}`;
  }
  return null;
}

/**
 * Parses one natural-language instruction into a render plan. Unmatched rules are ignored.
 */
export function buildFFmpegRenderPlan(instruction: string): FFmpegRenderPlan {
  const text = instruction.trim();

  let startSeconds: number | null = null;
  let durationSeconds: number | null = null;

  const explicitRange = text.match(RANGE_PATTERN) ?? text.match(GENERIC_RANGE_PATTERN);
  if (explicitRange) {
    const rawStart = explicitRange[1];
    const rawEnd = explicitRange[2];
    const start = rawStart === undefined ? null : parseTimeToken(rawStart);
    const end = rawEnd === undefined ? null : parseTimeToken(rawEnd);
    if (start !== null && end !== null && end > start) {
      startSeconds = start;
      durationSeconds = end - start;
    }
  } else {
    const trimFirst = text.match(TRIM_FIRST_PATTERN);
    if (trimFirst) {
      const rawSeconds = trimFirst[1];
      const seconds = rawSeconds === undefined ? NaN : Number(rawSeconds);
      if (Number.isFinite(seconds) && seconds > 0) startSeconds = seconds;
    } else {
      const trimDuration = text.match(TRIM_DURATION_PATTERN);
      if (trimDuration) {
        const rawSeconds = trimDuration[1];
        const seconds = rawSeconds === undefined ? null : parseTimeToken(rawSeconds);
        if (seconds !== null && seconds > 0) durationSeconds = seconds;
      }
    }
  }

  let scale: FFmpegRenderPlan['scale'] = null;
  const scaleMatch = text.match(SCALE_PATTERN);
  if (scaleMatch) {
    const rawWidth = scaleMatch[1];
    const rawHeight = scaleMatch[2];
    const width = rawWidth === undefined ? NaN : Number(rawWidth);
    const height = rawHeight === undefined ? NaN : Number(rawHeight);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      scale = { width: Math.round(width), height: Math.round(height) };
    }
  }

  let speedFactor: number | null = null;
  const speedUp = text.match(SPEED_UP_PATTERN);
  if (speedUp) {
    const rawValue = speedUp[1];
    const value = rawValue === undefined ? NaN : Number(rawValue);
    if (Number.isFinite(value) && value > 0) speedFactor = value;
  } else {
    const slowTo = text.match(SLOW_DOWN_TO_PATTERN);
    const slowBy = text.match(SLOW_DOWN_PATTERN);
    if (slowTo) {
      const rawValue = slowTo[1];
      const value = rawValue === undefined ? NaN : Number(rawValue);
      if (Number.isFinite(value) && value > 0 && value < 1) speedFactor = value;
    } else if (slowBy) {
      const rawValue = slowBy[1];
      const value = rawValue === undefined ? NaN : Number(rawValue);
      if (Number.isFinite(value) && value > 0) speedFactor = 1 / value;
    }
  }

  let fadeInDurationSec: number | null = null;
  const fadeIn = text.match(FADE_IN_PATTERN);
  if (fadeIn) {
    const rawValue = fadeIn[1];
    const value = rawValue === undefined ? null : Number(rawValue);
    fadeInDurationSec = value !== null && Number.isFinite(value) && value > 0
      ? value
      : DEFAULT_FADE_SECONDS;
  }

  let fadeOutDurationSec: number | null = null;
  const fadeOut = text.match(FADE_OUT_PATTERN);
  if (fadeOut) {
    const rawValue = fadeOut[1];
    const value = rawValue === undefined ? null : Number(rawValue);
    fadeOutDurationSec = value !== null && Number.isFinite(value) && value > 0
      ? value
      : DEFAULT_FADE_SECONDS;
  }

  return {
    startSeconds,
    durationSeconds,
    scale,
    speedFactor,
    fadeInDurationSec,
    fadeOutDurationSec,
    volumeFilter: parseVolumeFilter(text),
  };
}

/** Length of video left after trimming, before any speed change. A requested length cannot exceed what the video has. */
function resolveTrimmedDuration(plan: FFmpegRenderPlan, videoEndSec: number | null): number | null {
  if (videoEndSec === null) return null;
  const remaining = Math.max(0, videoEndSec - (plan.startSeconds ?? 0));
  return plan.durationSeconds === null ? remaining : Math.min(plan.durationSeconds, remaining);
}

/** Length of source the render is limited to, or `null` when the source is not limited. */
function resolveKeepSeconds(plan: FFmpegRenderPlan, videoEndSec: number | null): number | null {
  const keep = plan.durationSeconds
    ?? (plan.startSeconds !== null ? resolveTrimmedDuration(plan, videoEndSec) : null);
  return keep !== null && keep > 0 ? keep : null;
}

function buildAtempoChain(factor: number): string[] {
  const filters: string[] = [];
  let remaining = factor;
  let guard = 0;
  while (remaining > 2 && guard < 8) {
    filters.push('atempo=2');
    remaining /= 2;
    guard += 1;
  }
  while (remaining < 0.5 && guard < 16) {
    filters.push('atempo=0.5');
    remaining /= 0.5;
    guard += 1;
  }
  filters.push(`atempo=${formatNumber(remaining)}`);
  return filters;
}

function buildVideoFilters(
  plan: FFmpegRenderPlan,
  trimmedDurationSec: number | null,
  videoStartSec: number,
): string[] {
  const filters: string[] = [];
  if (plan.scale) {
    filters.push(`scale=${plan.scale.width}:${plan.scale.height}`);
  }
  if (plan.speedFactor !== null && plan.speedFactor > 0) {
    filters.push(
      plan.speedFactor >= 1
        ? `setpts=PTS/${formatNumber(plan.speedFactor)}`
        : `setpts=PTS*${formatNumber(1 / plan.speedFactor)}`,
    );
  }
  if (plan.fadeInDurationSec !== null) {
    const start = Math.max(0, videoStartSec - (plan.startSeconds ?? 0)) / (plan.speedFactor ?? 1);
    filters.push(`fade=t=in:st=${formatNumber(start)}:d=${formatNumber(plan.fadeInDurationSec)}`);
  }
  if (plan.fadeOutDurationSec !== null && trimmedDurationSec !== null && trimmedDurationSec > 0) {
    const outputDuration = plan.speedFactor !== null && plan.speedFactor > 0
      ? trimmedDurationSec / plan.speedFactor
      : trimmedDurationSec;
    const start = Math.max(0, outputDuration - plan.fadeOutDurationSec);
    filters.push(`fade=t=out:st=${formatNumber(start)}:d=${formatNumber(plan.fadeOutDurationSec)}`);
  }
  return filters;
}

function buildAudioFilters(plan: FFmpegRenderPlan): string[] {
  const filters: string[] = [];
  if (plan.speedFactor !== null && plan.speedFactor > 0) {
    filters.push(...buildAtempoChain(plan.speedFactor));
  }
  if (plan.volumeFilter) {
    filters.push(plan.volumeFilter);
  }
  return filters;
}

/**
 * Builds the complete FFmpeg argument vector for one render pass.
 */
export function buildFFmpegArgs(context: FFmpegArgsContext): string[] {
  const { plan, inputPath, outputPath, media } = context;
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];

  if (plan.startSeconds !== null && plan.startSeconds > 0) {
    args.push('-ss', formatNumber(plan.startSeconds));
  }
  const trimmedDuration = resolveTrimmedDuration(plan, media.durationSec);
  const keepSeconds = resolveKeepSeconds(plan, media.durationSec);
  // Placed before `-i` so it limits the source, not the output of a speed change.
  if (keepSeconds !== null) args.push('-t', formatNumber(keepSeconds));
  args.push('-i', inputPath);
  // The input limit counts from each stream's first frame, so a track that starts late would overrun the trim.
  if (keepSeconds !== null) args.push('-t', formatNumber(keepSeconds / (plan.speedFactor ?? 1)));

  const videoFilters = buildVideoFilters(plan, trimmedDuration, media.videoStartSec ?? 0);
  if (videoFilters.length > 0) args.push('-vf', videoFilters.join(','));

  const audioFilters = buildAudioFilters(plan);
  if (media.hasAudio && audioFilters.length > 0) {
    // `atempo` does not scale a stream's start offset, so a late start is filled with silence first.
    if ((media.audioStartSec ?? 0) > (plan.startSeconds ?? 0)) audioFilters.unshift('aresample=first_pts=0');
    args.push('-af', audioFilters.join(','));
  }

  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-c:a', 'aac',
    '-movflags', '+faststart',
    outputPath,
  );
  return args;
}

/** Readable list of the rules in a plan; empty when the instruction matched none. */
export function describeRenderRules(plan: FFmpegRenderPlan): string[] {
  const rules: string[] = [];
  if (plan.startSeconds !== null) rules.push(`start at ${formatNumber(plan.startSeconds)}s`);
  if (plan.durationSeconds !== null) rules.push(`keep ${formatNumber(plan.durationSeconds)}s`);
  if (plan.scale) rules.push(`resize to ${plan.scale.width}x${plan.scale.height}`);
  if (plan.speedFactor !== null) rules.push(`speed ${formatNumber(plan.speedFactor)}x`);
  if (plan.fadeInDurationSec !== null) rules.push(`fade in over ${formatNumber(plan.fadeInDurationSec)}s`);
  if (plan.fadeOutDurationSec !== null) rules.push(`fade out over ${formatNumber(plan.fadeOutDurationSec)}s`);
  if (plan.volumeFilter) {
    const value = plan.volumeFilter.slice('volume='.length);
    if (value.endsWith('dB')) rules.push(`volume ${value.startsWith('-') ? '' : '+'}${value}`);
    else rules.push(`volume at ${formatNumber(Number(value) * 100)}%`);
  }
  return rules;
}

/** Why a plan cannot be rendered against this source, or `null` when every rule can be applied. */
export function findRenderPlanProblem(plan: FFmpegRenderPlan, media: FFmpegMediaInfo): string | null {
  if (describeRenderRules(plan).length === 0) return 'No render rule was recognised in the instruction.';
  // ffmpeg silently ignores `-vf` without a video stream, so reported rules would be false.
  if (!media.hasVideo) return 'Cannot render: no video stream was detected in the source.';
  if (plan.volumeFilter && !media.hasAudio) {
    return 'Cannot change volume: no audio stream was detected in the source.';
  }
  if (plan.startSeconds !== null && media.durationSec === null) {
    return 'Cannot trim: the video duration could not be determined.';
  }
  if (plan.startSeconds !== null && media.durationSec !== null && plan.startSeconds >= media.durationSec) {
    return 'Cannot trim: the start time is at or beyond the end of the video.';
  }
  // Checked on the source, because silence padded in front of a late track is not audio.
  const keepSeconds = resolveKeepSeconds(plan, media.durationSec);
  const audioStartSec = media.audioContentStartSec ?? media.audioStartSec ?? 0;
  const startsAfterKeptPart = keepSeconds !== null
    && audioStartSec >= (plan.startSeconds ?? 0) + keepSeconds - TIMESTAMP_PRECISION_SEC;
  const endsBeforeKeptPart = plan.startSeconds !== null && plan.startSeconds > 0 && media.audioEndSec !== undefined
    && plan.startSeconds >= media.audioEndSec - TIMESTAMP_PRECISION_SEC;
  if (plan.volumeFilter && (startsAfterKeptPart || endsBeforeKeptPart)) {
    return 'Cannot change volume: the kept part of the source contains no audio.';
  }
  if (plan.fadeOutDurationSec !== null && media.durationSec === null) {
    return 'Cannot fade out: the video duration could not be determined.';
  }
  return null;
}
