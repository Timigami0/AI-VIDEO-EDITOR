import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createAILabPlatform, type AILabPlatform } from '../../src/index.ts';
import {
  blendMomentScore,
  computeFoldStats,
  predictMomentPreference,
  trainCVGatedPreferenceModel,
  type FeedbackObservation,
} from '../../src/systems/reference-learning/index.ts';
import { REFERENCE_TALKING_HEAD_PRESET } from '../../src/systems/style-intelligence/index.ts';

describe('Reference Learning System (System 4)', () => {
  let tmpDir: string;
  let platform: AILabPlatform;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-lab-ref-'));
    platform = createAILabPlatform({
      envMap: {
        AI_LAB_ENV: 'test',
        AI_LAB_LOG_LEVEL: 'error',
        AI_LAB_DATA_DIR: tmpDir,
        AI_LAB_DB_PATH: path.join(tmpDir, 'test.db'),
        AI_LAB_ASSET_ROOT: path.join(tmpDir, 'assets'),
        AI_LAB_ALLOW_PAID_SERVICES: 'false',
        AI_LAB_ALLOW_UNKNOWN_COST: 'false',
        AI_LAB_AI_PROVIDER: 'mock',
      },
      includeSimulatedProviders: true,
      logSink: () => {},
    });
  });

  afterEach(async () => {
    platform.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('creates reference profile, compares against existing styles, and derives custom style with corrections', async () => {
    const refAsset = await platform.registry.registerAsset({
      projectId: 'proj_ref',
      kind: 'reference_video',
      fileName: 'editing-reference1.mp4',
      mimeType: 'video/mp4',
      content: Buffer.from('reference-clip-bytes'),
    });

    const { referenceProfile, comparisons } =
      await platform.referenceLearning.createReferenceProfile({
        projectId: 'proj_ref',
        sourceAssetId: refAsset.id,
        title: 'Talking Head Reference',
        observed: {
          aspectRatio: '9:16',
          layoutMode: 'single_frame_full',
          subtitlePresentation: {
            present: true,
            typography: 'Barlow Bold',
            primaryColorHex: '#FFFFFF',
            activeHighlightColorHex: '#F5D033',
            positionVerticalPct: 72,
            wordsPerSegment: 4,
            animation: 'active_word_color',
          },
          shotDuration: { averageSeconds: 11, minSeconds: 2, maxSeconds: 11 },
          cuttingPattern: { frequency: 'low', cutsPerMinute: 3, punchInDetected: true },
          zoomPattern: { intensity: 'none', scaleChangeDetected: false },
          transitions: 'hard_cut',
          colorCharacteristics: 'natural',
          audioCharacteristics: {
            speechDominant: true,
            backgroundMusicMode: 'none',
            meanLoudnessLufs: -16,
          },
          visualRhythm: 'calm_conversational',
        },
      });

    assert.equal(referenceProfile.matchedStyleProfileId, REFERENCE_TALKING_HEAD_PRESET.id);
    assert.equal(comparisons[0]?.styleId, REFERENCE_TALKING_HEAD_PRESET.id);
    assert.equal(comparisons[0]?.similarityScore, 1);

    const derived = platform.referenceLearning.deriveStyleFromReference(referenceProfile, {
      name: 'Refined Talking Head',
      corrections: { subtitles: { wordsPerSegment: 3 } },
    });
    assert.equal(derived.source, 'learned_reference');
    assert.equal(derived.subtitles.wordsPerSegment, 3);
    assert.equal(derived.subtitles.activeWordColor, '#F5D033');
  });

  it('enforces cold-start threshold and rejects preference activation below 20 observations', () => {
    for (let i = 0; i < 12; i++) {
      platform.referenceLearning.recordFeedback({
        scopeKey: 'user_cold',
        projectId: 'proj_1',
        targetId: `m_${i}`,
        targetKind: 'moment',
        decision: i % 2 === 0 ? 'good' : 'bad',
        features: {
          loudnessZ: i % 2 === 0 ? 4.0 : 1.0,
          shoutScore: 0.5,
          laughScore: 0.1,
          crowdScore: 0.0,
          reactScore: 0.1,
          meanDb: -18,
          peakDb: -2,
        },
      });
    }

    const model = platform.referenceLearning.trainPreferenceModel('user_cold');
    assert.equal(model.ok, false);
    assert.equal(model.cvStrategy, 'insufficient_data');
    assert.equal(model.blendWeight, 0);
    assert.equal(model.retainsBaseModelsUntrained, true);
  });

  it('computes fold normalization strictly on training fold rows (no validation leakage)', () => {
    const trainOnlyStats = computeFoldStats([
      [1, 10],
      [3, 20],
    ]);
    assert.deepEqual(trainOnlyStats.mu, [2, 15]);
    // Held-out validation extreme outlier [1000, 1000] does not alter trainOnlyStats
    const withOutlierStats = computeFoldStats([
      [1, 10],
      [3, 20],
      [1000, 1000],
    ]);
    assert.notDeepEqual(trainOnlyStats.mu, withOutlierStats.mu);
  });

  it('activates CV-gated preference model on separable observations and tracks discouraged effects', () => {
    const scope = 'user_taste_1';

    for (let i = 0; i < 24; i++) {
      const isGood = i < 12;
      platform.referenceLearning.recordFeedback({
        scopeKey: scope,
        projectId: 'proj_taste',
        targetId: `moment_${i}`,
        targetKind: 'moment',
        decision: isGood ? 'good' : 'bad',
        features: isGood
          ? {
              loudnessZ: 4.2 + (i % 3) * 0.2,
              shoutScore: 0.75,
              laughScore: 0.6,
              crowdScore: 0.3,
              reactScore: 0.4,
              meanDb: -14,
              peakDb: -1.5,
            }
          : {
              loudnessZ: 1.1 + (i % 3) * 0.1,
              shoutScore: 0.02,
              laughScore: 0.01,
              crowdScore: 0.0,
              reactScore: 0.02,
              meanDb: -30,
              peakDb: -14,
            },
        styleTags: isGood
          ? { layoutMode: 'single_frame_full', effectsUsed: ['caption_highlight'] }
          : { layoutMode: 'split_stack', effectsUsed: ['zoom:aggressive'] },
      });
    }

    const trained = platform.referenceLearning.trainPreferenceModel(scope);
    assert.equal(trained.foldIsolatedNormalization, true);
    assert.equal(trained.cvStrategy, 'loocv');
    assert.equal(trained.ok, true);
    assert.ok(trained.cvAccuracy >= trained.majorityBaseline + 0.05);
    assert.ok(trained.blendWeight > 0);
    assert.ok(trained.discouragedEffects.includes('zoom:aggressive'));

    const probHigh = predictMomentPreference(trained, {
      loudnessZ: 4.5,
      shoutScore: 0.8,
      laughScore: 0.5,
      crowdScore: 0.2,
      reactScore: 0.3,
      meanDb: -14,
      peakDb: -2,
    });
    const probLow = predictMomentPreference(trained, {
      loudnessZ: 1.0,
      shoutScore: 0.0,
      laughScore: 0.0,
      crowdScore: 0.0,
      reactScore: 0.0,
      meanDb: -32,
      peakDb: -15,
    });
    assert.ok(probHigh !== null && probLow !== null && probHigh > probLow);
    assert.ok(blendMomentScore(7.0, trained, probHigh) > blendMomentScore(7.0, trained, probLow));
  });

  it('keeps preference blending disabled when feedback labels are contradictory noise', () => {
    const noisyObs: FeedbackObservation[] = [];
    for (let i = 0; i < 24; i++) {
      noisyObs.push({
        id: `n_${i}`,
        scopeKey: 'noisy',
        projectId: 'p',
        targetId: `t_${i}`,
        targetKind: 'moment',
        decision: i % 2 === 0 ? 'good' : 'bad',
        // Identical features for good & bad -> impossible to beat majority baseline
        features: {
          loudnessZ: 2.5,
          shoutScore: 0.3,
          laughScore: 0.2,
          crowdScore: 0.1,
          reactScore: 0.1,
          meanDb: -20,
          peakDb: -6,
        },
        createdAt: new Date().toISOString(),
      });
    }

    const model = trainCVGatedPreferenceModel('noisy', noisyObs);
    assert.equal(model.ok, false);
    assert.equal(model.blendWeight, 0);
  });
});
