import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createAILabPlatform, type AILabPlatform } from '../../src/index.ts';
import {
  REFERENCE_TALKING_HEAD_PRESET,
  SPLIT_STACK_PRESET,
} from '../../src/systems/style-intelligence/index.ts';

describe('Editing Style Intelligence (System 3)', () => {
  let tmpDir: string;
  let platform: AILabPlatform;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-lab-style-'));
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

  it('seeds reference talking-head and split-stack presets cleanly', () => {
    const profiles = platform.styleIntelligence.listProfiles();
    assert.equal(profiles.length, 2);

    const ref = platform.styleIntelligence.getProfile(REFERENCE_TALKING_HEAD_PRESET.id);
    assert.equal(ref.composition.aspectRatio, '9:16');
    assert.equal(ref.subtitles.activeWordColor, '#F5D033');
    assert.equal(ref.subtitles.wordsPerSegment, 4);
    assert.equal(ref.audio.backgroundMusicMode, 'none');

    const stack = platform.styleIntelligence.getProfile(SPLIT_STACK_PRESET.id);
    assert.equal(stack.composition.layoutMode, 'split_stack');
    assert.equal(stack.composition.autoSwitchOnFlatUi, true);
  });

  it('versions style updates immutably without overwriting prior versions', () => {
    const v1 = platform.styleIntelligence.getProfile(REFERENCE_TALKING_HEAD_PRESET.id, 1);
    const v2 = platform.styleIntelligence.updateProfile(REFERENCE_TALKING_HEAD_PRESET.id, {
      subtitles: { fontSize: 72, activeWordColor: '#2EE6C5' },
      zoom: { intensity: 'subtle' },
    });

    assert.equal(v1.version, 1);
    assert.equal(v1.subtitles.fontSize, 64);
    assert.equal(v2.version, 2);
    assert.equal(v2.subtitles.fontSize, 72);
    assert.equal(v2.subtitles.activeWordColor, '#2EE6C5');
    assert.equal(v2.zoom.intensity, 'subtle');

    // v1 remains intact
    const refetchedV1 = platform.styleIntelligence.getProfile(REFERENCE_TALKING_HEAD_PRESET.id, 1);
    assert.equal(refetchedV1.subtitles.fontSize, 64);
  });

  it('translates natural-language editing instructions via AI Gateway into validated parameters', async () => {
    const res = await platform.styleIntelligence.translateNaturalLanguage({
      baseStyleId: REFERENCE_TALKING_HEAD_PRESET.id,
      instruction:
        'Make the subtitles more prominent and teal, make zoom less aggressive, reduce unnecessary cuts, and keep the original audio',
      useAIGateway: true,
      persistNewVersion: true,
    });

    assert.equal(res.usedAIGateway, true);
    assert.ok(res.updatedProfile);
    assert.equal(res.updatedProfile.version, 2);
    assert.equal(res.updatedProfile.subtitles.fontSize, 76);
    assert.equal(res.updatedProfile.subtitles.activeWordColor, '#2EE6C5');
    assert.equal(res.updatedProfile.zoom.intensity, 'subtle');
    assert.equal(res.updatedProfile.pacing.cuttingFrequency, 'low');
    assert.equal(res.updatedProfile.audio.preserveOriginalSpeech, true);
    assert.equal(res.updatedProfile.audio.backgroundMusicMode, 'none');
  });
});
