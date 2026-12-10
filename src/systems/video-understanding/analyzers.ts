import type {
  AudioEventScores,
  AudioFeatureChunk,
  SceneSegment,
  TranscriptWord,
  VideoMetadata,
} from './contracts.ts';

function median(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Computes rolling MAD-normalized loudness z-scores across sequential audio chunks.
 * Uses median + MAD (`1.4826 * median(|x - median|)`) so isolated peaks do not skew baseline.
 */
export function computeRobustLoudnessZScores(
  meanDbValues: ReadonlyArray<number>,
  options?: { historyWindow?: number; minHistory?: number; silenceDbFloor?: number },
): number[] {
  const historyWindow = options?.historyWindow ?? 18;
  const minHistory = options?.minHistory ?? 3;
  const silenceFloor = options?.silenceDbFloor ?? -55;

  const zScores: number[] = [];
  const history: number[] = [];

  for (const val of meanDbValues) {
    const prev = history.slice(-historyWindow);
    if (prev.length < minHistory || val < silenceFloor) {
      zScores.push(0);
    } else {
      const base = median(prev);
      const mad = median(prev.map((x) => Math.abs(x - base))) * 1.4826;
      const z = (val - base) / Math.max(mad, 2.0);
      zScores.push(Number(z.toFixed(3)));
    }
    history.push(val);
  }

  return zScores;
}

/**
 * Fuses loudness jump with acoustic reaction probabilities, capping loudness
 * contribution at 6.0 so constant loud background audio cannot outrank vocal reactions.
 */
export function scoreAudioMoment(loudnessZ: number, events: AudioEventScores): number {
  const cappedZ = Math.min(Math.max(loudnessZ, 0), 6.0);
  const score =
    cappedZ +
    8 * Math.max(events.shout, events.laugh) +
    4 * events.crowd +
    3 * events.react;
  return Number(score.toFixed(2));
}

/**
 * Extends a target cut endpoint up to `maxExtraSec` so clips finish cleanly
 * at sentence punctuation or a natural speech pause (`>= 0.7s`) instead of mid-word.
 */
export function alignSentenceEnd(
  words: ReadonlyArray<TranscriptWord>,
  targetEndSec: number,
  maxExtraSec: number,
  hardLimitSec: number,
): number {
  const normalized = [...words].sort((a, b) => a.startSec - b.startSec);
  const isMidSpeech = normalized.some(
    (w) => w.startSec <= targetEndSec && targetEndSec < w.endSec + 0.35,
  );
  if (!isMidSpeech) {
    return Number(Math.min(targetEndSec, hardLimitSec).toFixed(2));
  }

  for (let i = 0; i < normalized.length; i++) {
    const w = normalized[i]!;
    if (w.endSec < targetEndSec) continue;
    const next = normalized[i + 1];
    const endsSentence = /[.?!]$/.test(w.text.trim());
    const hasPause = next ? next.startSec - w.endSec >= 0.7 : true;
    if ((endsSentence || hasPause) && w.endSec <= targetEndSec + maxExtraSec) {
      return Number(Math.min(w.endSec + 0.5, hardLimitSec).toFixed(2));
    }
  }

  return Number(Math.min(targetEndSec + maxExtraSec, hardLimitSec).toFixed(2));
}

/**
 * Enforces monotonic word timings and groups words into readable short subtitle lines.
 */
export function groupWordsIntoSubtitleLines(
  words: ReadonlyArray<TranscriptWord>,
  options?: { maxWordsPerLine?: number; maxCharsPerLine?: number; pauseBreakSec?: number },
): Array<{ startSec: number; endSec: number; words: TranscriptWord[]; lineText: string }> {
  const maxWords = options?.maxWordsPerLine ?? 4;
  const maxChars = options?.maxCharsPerLine ?? 28;
  const pauseBreak = options?.pauseBreakSec ?? 0.35;

  const sorted = [...words].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const cleaned: TranscriptWord[] = [];
  let lastStart = -1;
  for (const w of sorted) {
    const st = Math.max(w.startSec, lastStart + 0.04);
    const en = Math.max(w.endSec, st + 0.1);
    cleaned.push({ ...w, startSec: Number(st.toFixed(3)), endSec: Number(en.toFixed(3)) });
    lastStart = st;
  }

  const lines: Array<{ startSec: number; endSec: number; words: TranscriptWord[]; lineText: string }> =
    [];
  let cur: TranscriptWord[] = [];

  const flush = () => {
    if (cur.length === 0) return;
    lines.push({
      startSec: cur[0]!.startSec,
      endSec: cur[cur.length - 1]!.endSec,
      words: cur,
      lineText: cur.map((x) => x.text.trim()).join(' '),
    });
    cur = [];
  };

  for (const w of cleaned) {
    const candidateText = [...cur, w].map((x) => x.text.trim()).join(' ');
    const prev = cur[cur.length - 1];
    const gapExceeded = prev ? w.startSec - prev.endSec > pauseBreak : false;
    if (cur.length > 0 && (cur.length >= maxWords || candidateText.length > maxChars || gapExceeded)) {
      flush();
    }
    cur.push(w);
  }
  flush();

  return lines;
}

/**
 * Multimodal agreement guard: only emits a visual-context note when BOTH visual ratio
 * and spoken transcript keywords agree, avoiding hallucinated claims from visual heuristics alone.
 */
export function checkMultimodalAgreement(
  flatUiRatio: number,
  transcriptText: string,
  options?: { minUiRatio?: number; keywords?: RegExp },
): string | null {
  const minRatio = options?.minUiRatio ?? 0.25;
  const pattern = options?.keywords ?? /\b(map|menu|zoom|waypoint|screen|slide|chart)\b/i;
  if (flatUiRatio >= minRatio && pattern.test(transcriptText)) {
    return 'Visual flat-UI/screen interval confirmed by spoken transcript cues.';
  }
  return null;
}

export interface VideoUnderstandingPorts {
  readonly analyzerMode: 'simulated' | 'worker_real';
  probeMetadata(sourceRef: string): Promise<VideoMetadata>;
  analyzeAudio(sourceRef: string, metadata: VideoMetadata): Promise<AudioFeatureChunk[]>;
  transcribeWords(sourceRef: string, metadata: VideoMetadata): Promise<TranscriptWord[]>;
  detectScenes(sourceRef: string, metadata: VideoMetadata): Promise<SceneSegment[]>;
}

/**
 * Deterministic simulated Video Understanding stage adapter for offline Phase 3 tests.
 * Explicitly labeled `analyzerMode: 'simulated'`.
 */
export class SimulatedVideoUnderstandingAdapter implements VideoUnderstandingPorts {
  readonly analyzerMode = 'simulated' as const;

  async probeMetadata(_sourceRef: string): Promise<VideoMetadata> {
    return {
      durationSec: 40,
      width: 1080,
      height: 1920,
      fps: 30,
      hasAudio: true,
      codec: 'h264',
      bitrateKbps: 3500,
    };
  }

  async analyzeAudio(_sourceRef: string, metadata: VideoMetadata): Promise<AudioFeatureChunk[]> {
    const rawMeans = [-26, -25, -24, -14]; // 4x 10s chunks with peak in chunk 4
    const zScores = computeRobustLoudnessZScores(rawMeans);
    const chunks: AudioFeatureChunk[] = [];
    const chunkCount = Math.max(1, Math.min(rawMeans.length, Math.ceil(metadata.durationSec / 10)));

    for (let i = 0; i < chunkCount; i++) {
      const isPeak = i === chunkCount - 1;
      chunks.push({
        startSec: i * 10,
        endSec: Math.min(metadata.durationSec, (i + 1) * 10),
        meanDb: rawMeans[i] ?? -25,
        peakDb: isPeak ? -2.1 : -12.0,
        loudnessZ: zScores[i] ?? 0,
        peakOffsetSec: isPeak ? 4.5 : 2.0,
        events: isPeak
          ? { shout: 0.72, laugh: 0.18, crowd: 0.1, react: 0.35 }
          : { shout: 0.05, laugh: 0.05, crowd: 0.0, react: 0.02 },
      });
    }
    return chunks;
  }

  async transcribeWords(_sourceRef: string, _metadata: VideoMetadata): Promise<TranscriptWord[]> {
    return [
      { startSec: 0.2, endSec: 0.55, text: 'Watch', confidence: 0.96 },
      { startSec: 0.56, endSec: 0.9, text: 'this', confidence: 0.95 },
      { startSec: 0.92, endSec: 1.35, text: 'next', confidence: 0.94 },
      { startSec: 1.36, endSec: 1.85, text: 'part!', confidence: 0.97 },
      { startSec: 28.0, endSec: 28.4, text: 'Look', confidence: 0.95 },
      { startSec: 28.42, endSec: 28.7, text: 'at', confidence: 0.94 },
      { startSec: 28.72, endSec: 29.05, text: 'the', confidence: 0.93 },
      { startSec: 29.06, endSec: 29.5, text: 'map', confidence: 0.92 },
      { startSec: 29.52, endSec: 30.1, text: 'zoom', confidence: 0.91 },
      { startSec: 30.12, endSec: 30.8, text: 'now!', confidence: 0.96 },
      { startSec: 34.4, endSec: 34.8, text: 'That', confidence: 0.95 },
      { startSec: 34.82, endSec: 35.15, text: 'was', confidence: 0.94 },
      { startSec: 35.18, endSec: 35.8, text: 'wild.', confidence: 0.97 },
    ];
  }

  async detectScenes(_sourceRef: string, metadata: VideoMetadata): Promise<SceneSegment[]> {
    return [
      {
        id: 'scn_1',
        startSec: 0,
        endSec: Math.min(25, metadata.durationSec),
        visualType: 'talking_head',
        faceDetected: true,
        faceBox: { cx: 0.5, cy: 0.35, widthRatio: 0.28 },
        motionScore: 0.25,
      },
      {
        id: 'scn_2',
        startSec: Math.min(25, metadata.durationSec),
        endSec: metadata.durationSec,
        visualType: 'flat_ui_map_menu',
        faceDetected: false,
        motionScore: 0.12,
      },
    ];
  }
}
