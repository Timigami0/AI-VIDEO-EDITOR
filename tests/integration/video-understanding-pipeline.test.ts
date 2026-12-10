import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createAILabPlatform, type AILabPlatform } from '../../src/index.ts';
import { REFERENCE_TALKING_HEAD_PRESET } from '../../src/systems/style-intelligence/index.ts';
import {
  alignSentenceEnd,
  checkMultimodalAgreement,
  computeRobustLoudnessZScores,
  groupWordsIntoSubtitleLines,
  scoreAudioMoment,
} from '../../src/systems/video-understanding/index.ts';

describe('Video Understanding Pipeline & Editing-Plan Generation (System 5)', () => {
  let tmpDir: string;
  let platform: AILabPlatform;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-lab-vup-'));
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

  it('computes MAD loudness z-scores, scores moments, aligns sentence cuts, and checks multimodal agreement', () => {
    const z = computeRobustLoudnessZScores([-28, -27, -28, -26, -12, -58]);
    assert.equal(z[0], 0); // insufficient history
    assert.ok((z[4] ?? 0) > 4.0); // strong jump at -12 dB
    assert.equal(z[5], 0); // below -55 dB silence floor

    const loudOnly = scoreAudioMoment(10, { shout: 0, laugh: 0, crowd: 0, react: 0 });
    const vocalPeak = scoreAudioMoment(3, { shout: 0.8, laugh: 0, crowd: 0, react: 0 });
    assert.equal(loudOnly, 6); // capped loudness contribution
    assert.ok(vocalPeak > loudOnly);

    const words = [
      { startSec: 1.0, endSec: 1.5, text: 'Wait' },
      { startSec: 1.55, endSec: 2.3, text: 'look' },
      { startSec: 2.35, endSec: 3.1, text: 'there!' },
    ];
    // Target cut at 2.0s falls mid-sentence, so aligns to end of "there!" + 0.5s padding
    assert.equal(alignSentenceEnd(words, 2.0, 5.0, 10.0), 3.6);

    const lines = groupWordsIntoSubtitleLines(words, { maxWordsPerLine: 2 });
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.lineText, 'Wait look');
    assert.equal(lines[1]?.lineText, 'there!');

    // Multimodal agreement guard refuses visual-only claim if transcript lacks UI words
    assert.equal(checkMultimodalAgreement(0.4, 'hello world nice weather'), null);
    assert.ok(checkMultimodalAgreement(0.4, 'look at the map zoom now') !== null);
  });

  it('runs modular Video Understanding Pipeline with WAKE-WORK-SLEEP worker dispatch and generates a gated EditingPlan', async () => {
    const videoAsset = await platform.registry.registerAsset({
      projectId: 'proj_vup',
      kind: 'original_video',
      fileName: 'demo_upload.mp4',
      mimeType: 'video/mp4',
      content: Buffer.from('mock-video-upload-payload'),
    });

    // Record 4 rejections of zoom:aggressive so ReferenceLearning marks it discouraged
    for (let i = 0; i < 4; i++) {
      platform.referenceLearning.recordFeedback({
        scopeKey: 'proj_vup_scope',
        projectId: 'proj_vup',
        targetId: `rej_${i}`,
        targetKind: 'style_preview',
        decision: 'bad',
        styleTags: { effectsUsed: ['zoom:aggressive'] },
      });
    }

    const analysis = await platform.videoUnderstanding.analyzeVideo({
      projectId: 'proj_vup',
      sourceAssetId: videoAsset.id,
      preferenceScopeKey: 'proj_vup_scope',
      dispatchViaWorker: true,
    });

    // Returned to SLEEP after worker execution
    assert.equal(platform.resourceManager.getSystemMode(), 'SLEEP');
    assert.equal(platform.resourceManager.getActiveWorkerCount(), 0);
    assert.equal(analysis.analyzerMode, 'simulated');
    assert.ok(analysis.highlights.length >= 1);
    assert.ok(analysis.transcriptWords.length > 0);
    assert.equal(analysis.scenes.length, 2);

    // Update a custom style with zoom=aggressive to verify plan avoids discouraged effect
    const aggressiveStyle = platform.styleIntelligence.updateProfile(
      REFERENCE_TALKING_HEAD_PRESET.id,
      { zoom: { intensity: 'aggressive' } },
    );

    const plan = await platform.videoUnderstanding.generateEditingPlan({
      analysisId: analysis.id,
      styleProfileId: aggressiveStyle.id,
      userInstructions: 'Keep the original audio and add crisp yellow subtitles',
      preferenceScopeKey: 'proj_vup_scope',
    });

    assert.equal(plan.requiresHumanApproval, true);
    assert.equal(plan.timelineSegments.length, 2);
    assert.ok(plan.subtitleTrack.length >= 2);
    assert.ok(plan.discouragedEffectsAvoided.includes('zoom:aggressive'));
    assert.equal(plan.timelineSegments[0]?.zoomIntensity, 'none');
    assert.ok(plan.multimodalNotes.length >= 1);

    // Verify plan & analysis persisted in SQLite
    const fetchedAnalysis = platform.videoUnderstanding.getAnalysis(analysis.id);
    const fetchedPlan = platform.videoUnderstanding.getEditingPlan(plan.id);
    assert.equal(fetchedAnalysis.id, analysis.id);
    assert.equal(fetchedPlan.id, plan.id);
  });
});
