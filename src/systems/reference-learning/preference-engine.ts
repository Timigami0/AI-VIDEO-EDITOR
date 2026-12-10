import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import type {
  FeedbackObservation,
  MomentFeatureVector,
  TrainedPreferenceModel,
} from './types.ts';

export const PREFERENCE_FEATURE_NAMES = [
  'loudnessZ',
  'shoutScore',
  'laughScore',
  'crowdScore',
  'reactScore',
  'meanDb',
  'peakDb',
] as const;

export function toNumericVector(f: MomentFeatureVector): number[] {
  return [
    Math.min(f.loudnessZ, 6.0),
    f.shoutScore,
    f.laughScore,
    f.crowdScore,
    f.reactScore,
    f.meanDb,
    f.peakDb,
  ];
}

export interface NormalizationStats {
  mu: number[];
  sd: number[];
}

/**
 * Computes per-feature mean and standard deviation strictly on the supplied rows.
 * Used per CV fold to prevent normalization leakage from held-out validation rows.
 */
export function computeFoldStats(rows: ReadonlyArray<ReadonlyArray<number>>): NormalizationStats {
  const dim = rows[0]?.length ?? 0;
  const n = rows.length;
  const mu = new Array<number>(dim).fill(0);
  const sd = new Array<number>(dim).fill(1);
  if (n === 0 || dim === 0) return { mu, sd };

  for (const row of rows) {
    for (let j = 0; j < dim; j++) {
      mu[j] = (mu[j] ?? 0) + (row[j] ?? 0) / n;
    }
  }

  for (let j = 0; j < dim; j++) {
    let varSum = 0;
    for (const row of rows) {
      const diff = (row[j] ?? 0) - (mu[j] ?? 0);
      varSum += diff * diff;
    }
    sd[j] = Math.sqrt(varSum / n) + 1e-6;
  }

  return { mu, sd };
}

export function standardizeRows(
  rows: ReadonlyArray<ReadonlyArray<number>>,
  stats: NormalizationStats,
): number[][] {
  return rows.map((row) =>
    row.map((val, j) => (val - (stats.mu[j] ?? 0)) / (stats.sd[j] ?? 1)),
  );
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1 / (1 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1 + ez);
}

function fitLogisticRegression(
  X: ReadonlyArray<ReadonlyArray<number>>,
  y: ReadonlyArray<number>,
  options?: { l2?: number; iters?: number; lr?: number },
): { weights: number[]; bias: number } {
  const n = X.length;
  const dim = X[0]?.length ?? 0;
  const l2 = options?.l2 ?? 2.0;
  const iters = options?.iters ?? 600;
  const lr = options?.lr ?? 0.2;

  const weights = new Array<number>(dim).fill(0);
  let bias = 0;
  if (n === 0 || dim === 0) return { weights, bias };

  for (let step = 0; step < iters; step++) {
    const gradW = new Array<number>(dim).fill(0);
    let gradB = 0;

    for (let i = 0; i < n; i++) {
      const row = X[i]!;
      let z = bias;
      for (let j = 0; j < dim; j++) {
        z += (row[j] ?? 0) * (weights[j] ?? 0);
      }
      const err = sigmoid(z) - (y[i] ?? 0);
      gradB += err;
      for (let j = 0; j < dim; j++) {
        gradW[j] = (gradW[j] ?? 0) + (row[j] ?? 0) * err;
      }
    }

    for (let j = 0; j < dim; j++) {
      const reg = (l2 * (weights[j] ?? 0)) / n;
      weights[j] = (weights[j] ?? 0) - lr * ((gradW[j] ?? 0) / n + reg);
    }
    bias -= lr * (gradB / n);
  }

  return { weights, bias };
}

function predictRow(
  standardizedRow: ReadonlyArray<number>,
  weights: ReadonlyArray<number>,
  bias: number,
): number {
  let z = bias;
  for (let j = 0; j < weights.length; j++) {
    z += (standardizedRow[j] ?? 0) * (weights[j] ?? 0);
  }
  return sigmoid(z);
}

/**
 * Deterministic seeded Fisher-Yates shuffle so CV splits are reproducible.
 */
function deterministicOrder(n: number): number[] {
  const arr = Array.from({ length: n }, (_, i) => i);
  let state = 1337;
  for (let i = n - 1; i > 0; i--) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Deduplicates feedback observations by `targetId` (latest decision wins)
 * and extracts numeric feature vectors plus effect rejection statistics.
 */
export function prepareObservations(observations: ReadonlyArray<FeedbackObservation>): {
  latestByTarget: FeedbackObservation[];
  discouragedEffects: string[];
} {
  const latestMap = new Map<string, FeedbackObservation>();
  for (const obs of observations) {
    latestMap.set(obs.targetId, obs);
  }
  const latestByTarget = [...latestMap.values()];

  const effectCounts = new Map<string, { good: number; bad: number }>();
  for (const obs of latestByTarget) {
    const effects = obs.styleTags?.effectsUsed ?? [];
    for (const effect of effects) {
      const cur = effectCounts.get(effect) ?? { good: 0, bad: 0 };
      if (obs.decision === 'good') cur.good += 1;
      else cur.bad += 1;
      effectCounts.set(effect, cur);
    }
  }

  const discouragedEffects: string[] = [];
  for (const [effect, counts] of effectCounts.entries()) {
    const total = counts.good + counts.bad;
    const approvalRate = total > 0 ? counts.good / total : 1;
    if (counts.bad >= 3 && approvalRate < 0.2) {
      discouragedEffects.push(effect);
    }
  }

  return { latestByTarget, discouragedEffects: discouragedEffects.sort() };
}

/**
 * Trains a CV-gated L2 logistic regression preference model with strict
 * fold-isolated feature standardization (no validation leakage).
 */
export function trainCVGatedPreferenceModel(
  scopeKey: string,
  observations: ReadonlyArray<FeedbackObservation>,
  options?: { minSamples?: number; minPerClass?: number; minMarginOverBaseline?: number },
): TrainedPreferenceModel {
  const minSamples = options?.minSamples ?? 20;
  const minPerClass = options?.minPerClass ?? 5;
  const minMargin = options?.minMarginOverBaseline ?? 0.05;

  const { latestByTarget, discouragedEffects } = prepareObservations(observations);
  const featureSamples: Array<{ vec: number[]; label: number }> = [];

  for (const obs of latestByTarget) {
    if (!obs.features) continue;
    featureSamples.push({
      vec: toNumericVector(obs.features),
      label: obs.decision === 'good' ? 1 : 0,
    });
  }

  const n = featureSamples.length;
  const pos = featureSamples.filter((s) => s.label === 1).length;
  const neg = n - pos;
  const baseId = createId('pref');
  const updatedAt = nowIso();

  if (n < minSamples || pos < minPerClass || neg < minPerClass) {
    const baseline = n > 0 ? Math.max(pos, neg) / n : 0;
    return {
      id: baseId,
      schemaVersion: SCHEMA_VERSION,
      scopeKey,
      trainingMethod: 'l2_logistic_regression_observations_only',
      retainsBaseModelsUntrained: true,
      ok: false,
      reason: `Insufficient labeled samples: ${n} total (${pos} good, ${neg} bad). Need >= ${minSamples} total and >= ${minPerClass} per class.`,
      sampleCount: n,
      positiveCount: pos,
      negativeCount: neg,
      cvStrategy: 'insufficient_data',
      foldIsolatedNormalization: true,
      cvAccuracy: 0,
      majorityBaseline: Number(baseline.toFixed(4)),
      blendWeight: 0,
      featureNames: [...PREFERENCE_FEATURE_NAMES],
      weights: [],
      bias: 0,
      mu: [],
      sd: [],
      discouragedEffects,
      updatedAt,
    };
  }

  const cvStrategy: 'loocv' | '5_fold' = n <= 100 ? 'loocv' : '5_fold';
  const kFolds = cvStrategy === 'loocv' ? n : 5;
  const order = deterministicOrder(n);

  let hits = 0;
  for (let fold = 0; fold < kFolds; fold++) {
    const testIdx = new Set<number>();
    for (let posIdx = fold; posIdx < n; posIdx += kFolds) {
      testIdx.add(order[posIdx]!);
    }

    const trainX: number[][] = [];
    const trainY: number[] = [];
    const testX: number[][] = [];
    const testY: number[] = [];

    for (let idx = 0; idx < n; idx++) {
      const sample = featureSamples[idx]!;
      if (testIdx.has(idx)) {
        testX.push(sample.vec);
        testY.push(sample.label);
      } else {
        trainX.push(sample.vec);
        trainY.push(sample.label);
      }
    }

    // Fold-isolated normalization: mu and sd computed strictly on trainX
    const foldStats = computeFoldStats(trainX);
    const trainStd = standardizeRows(trainX, foldStats);
    const testStd = standardizeRows(testX, foldStats);

    const { weights, bias } = fitLogisticRegression(trainStd, trainY);
    for (let i = 0; i < testStd.length; i++) {
      const prob = predictRow(testStd[i]!, weights, bias);
      const pred = prob >= 0.5 ? 1 : 0;
      if (pred === testY[i]) hits += 1;
    }
  }

  const cvAccuracy = hits / n;
  const majorityBaseline = Math.max(pos, neg) / n;
  const ok = cvAccuracy >= majorityBaseline + minMargin;

  // Fit final model on all samples for inference (activated only when ok === true)
  const allX = featureSamples.map((s) => s.vec);
  const allY = featureSamples.map((s) => s.label);
  const fullStats = computeFoldStats(allX);
  const allStd = standardizeRows(allX, fullStats);
  const finalFit = fitLogisticRegression(allStd, allY);
  const blendWeight = ok ? Number(Math.min(0.6, Math.max(0, (n - 20) / 150)).toFixed(4)) : 0;

  return {
    id: baseId,
    schemaVersion: SCHEMA_VERSION,
    scopeKey,
    trainingMethod: 'l2_logistic_regression_observations_only',
    retainsBaseModelsUntrained: true,
    ok,
    reason: ok
      ? `Cross-validation passed (${(cvAccuracy * 100).toFixed(1)}% vs ${(majorityBaseline * 100).toFixed(1)}% baseline); blend weight ${(blendWeight * 100).toFixed(0)}%.`
      : `Cross-validation (${(cvAccuracy * 100).toFixed(1)}%) did not beat baseline + margin (${((majorityBaseline + minMargin) * 100).toFixed(1)}%); preference blending stays disabled.`,
    sampleCount: n,
    positiveCount: pos,
    negativeCount: neg,
    cvStrategy,
    foldIsolatedNormalization: true,
    cvAccuracy: Number(cvAccuracy.toFixed(4)),
    majorityBaseline: Number(majorityBaseline.toFixed(4)),
    blendWeight,
    featureNames: [...PREFERENCE_FEATURE_NAMES],
    weights: finalFit.weights.map((w) => Number(w.toFixed(6))),
    bias: Number(finalFit.bias.toFixed(6)),
    mu: fullStats.mu.map((m) => Number(m.toFixed(6))),
    sd: fullStats.sd.map((s) => Number(s.toFixed(6))),
    discouragedEffects,
    updatedAt,
  };
}

export function predictMomentPreference(
  model: TrainedPreferenceModel,
  features: MomentFeatureVector,
): number | null {
  if (!model.ok || model.weights.length === 0) return null;
  const raw = toNumericVector(features);
  const standardized = raw.map((v, j) => (v - (model.mu[j] ?? 0)) / (model.sd[j] ?? 1));
  return Number(predictRow(standardized, model.weights, model.bias).toFixed(4));
}

export function blendMomentScore(
  baseScore: number,
  model: TrainedPreferenceModel | null,
  tasteProbability: number | null,
): number {
  if (!model || !model.ok || model.blendWeight <= 0 || tasteProbability === null) {
    return Number(baseScore.toFixed(2));
  }
  const wt = model.blendWeight;
  return Number(((1 - wt) * baseScore + wt * 12 * tasteProbability).toFixed(2));
}
