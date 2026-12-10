import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { StructuredLogger } from '../../src/core/logging/logger.ts';
import { openDatabase } from '../../src/core/persistence/database.ts';
import { AuditLogStore } from '../../src/core/security/audit-log.ts';
import { LocalAssetStore } from '../../src/systems/registry/storage-port.ts';
import { AssetAndModelRegistry } from '../../src/systems/registry/asset-model-registry.ts';
import {
  QualityAssuranceService,
  SimulatedQAAdapter,
  type QualityAssurancePorts,
  DEFAULT_QA_THRESHOLDS,
} from '../../src/systems/quality-assurance/index.ts';
import type { MediaProbeResult, BlackFrameCheckResult, AudioLevelCheckResult, SubtitleCheckResult, RenderingErrorCheckResult } from '../../src/systems/quality-assurance/contracts.ts';
import { LocalFFmpegQAAdapter, type MediaToolRunner } from '../../src/systems/quality-assurance/index.ts';

describe('Quality Assurance System', () => {
  let db: DatabaseSync;
  let auditLog: AuditLogStore;
  let storage: LocalAssetStore;
  let registry: AssetAndModelRegistry;
  let qaService: QualityAssuranceService;
  const silentLogger = new StructuredLogger('error', () => {});
  let tmpDir: string;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    auditLog = new AuditLogStore(db);
    tmpDir = '/tmp/ai-lab-qa-test';
    storage = new LocalAssetStore(tmpDir);
    registry = new AssetAndModelRegistry(db, storage, auditLog);
  });

  afterEach(() => {
    db.close();
  });

  function createTestQAService(overrides?: Partial<QualityAssurancePorts>): QualityAssuranceService {
    const mockPorts: QualityAssurancePorts = {
      probeMedia: overrides?.probeMedia ?? new SimulatedQAAdapter().probeMedia,
      detectBlackFrames: overrides?.detectBlackFrames ?? new SimulatedQAAdapter().detectBlackFrames,
      analyzeAudioLevels: overrides?.analyzeAudioLevels ?? new SimulatedQAAdapter().analyzeAudioLevels,
      checkSubtitles: overrides?.checkSubtitles ?? new SimulatedQAAdapter().checkSubtitles,
      checkRenderingErrors: overrides?.checkRenderingErrors ?? new SimulatedQAAdapter().checkRenderingErrors,
    };
    return new QualityAssuranceService({
      db,
      registry,
      ports: mockPorts,
      logger: silentLogger,
    });
  }

  async function registerTestAsset(overrides: Partial<{
    kind: string;
    fileName: string;
    content: Buffer;
    metadata: Record<string, unknown>;
  }> = {}) {
    return registry.registerAsset({
      projectId: 'test-project',
      kind: (overrides.kind ?? 'preview_video') as any,
      fileName: overrides.fileName ?? 'test.mp4',
      mimeType: 'video/mp4',
      content: overrides.content ?? Buffer.from('fake-video-data'),
      metadata: overrides.metadata ?? {},
    });
  }

  describe('Media Existence Check', () => {
    it('passes when media file exists', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'media_existence');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /exists and is accessible/);
    });

    it('fails with error when media file does not exist', async () => {
      const asset = await registerTestAsset();
      const missingPorts = new SimulatedQAAdapter();
      const baseProbeMedia = missingPorts.probeMedia.bind(missingPorts);
      missingPorts.probeMedia = async () => ({
        ...(await baseProbeMedia('')),
        exists: false,
        sizeBytes: 0,
      });

      const qa = createTestQAService(missingPorts);
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'media_existence');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /does not exist/);
      assert.ok(check?.suggestedCorrection?.includes('Verify the file path'));
    });
  });

  describe('Corrupted File Check', () => {
    it('passes when file is not corrupted', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'corrupted_file');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /No corruption detected/);
    });

    it('fails with error when file is corrupted', async () => {
      const asset = await registerTestAsset();
      const corruptedPorts = new SimulatedQAAdapter();
      const baseProbeMedia = corruptedPorts.probeMedia.bind(corruptedPorts);
      corruptedPorts.probeMedia = async () => ({
        ...(await baseProbeMedia('')),
        isCorrupted: true,
        corruptionDetails: 'Invalid MP4 atom structure',
      });

      const qa = createTestQAService(corruptedPorts);
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'corrupted_file');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /corrupted/);
      assert.ok(check?.suggestedCorrection?.includes('Re-encode'));
    });
  });

  describe('Black Frame Detection', () => {
    it('passes when no black frames', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'black_frames');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /No black frames detected/);
    });

    it('warns when some black frames present but under threshold', async () => {
      const asset = await registerTestAsset();
      const blackFramePorts = new SimulatedQAAdapter();
      blackFramePorts.detectBlackFrames = async () => ({
        totalFrames: 1800,
        blackFrames: 9,
        blackFramePercentage: 0.5,
        blackFrameRanges: [{ startSec: 10, endSec: 10.3 }],
      });

      const qa = createTestQAService({ detectBlackFrames: blackFramePorts.detectBlackFrames });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'black_frames');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /0\.50%/);
    });

    it('fails with error when black frames exceed threshold', async () => {
      const asset = await registerTestAsset();
      const blackFramePorts = new SimulatedQAAdapter();
      blackFramePorts.detectBlackFrames = async () => ({
        totalFrames: 1800,
        blackFrames: 36,
        blackFramePercentage: 2.0,
        blackFrameRanges: [{ startSec: 10, endSec: 10.72 }],
      });

      const qa = createTestQAService({ detectBlackFrames: blackFramePorts.detectBlackFrames });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'black_frames');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /2\.00% \(max allowed: 1%\)/);
      assert.ok(check?.suggestedCorrection?.includes('Remove or replace'));
    });
  });

  describe('Audio Clipping Check', () => {
    it('passes when no clipping', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'audio_clipping');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /No audio clipping detected/);
    });

    it('passes with zero clipped samples and at least 0.1 dB of peak headroom', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: -0.3,
        rmsDb: -15,
        clippedSamples: 0,
        clippingPercentage: 0,
        silentRegions: [],
        totalSilenceSec: 0,
        silencePercentage: 0,
      });

      const qa = createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });
      assert.equal(report.checks.find((check) => check.checkId === 'audio_clipping')?.severity, 'pass');
    });

    it('passes at exactly -0.1 dB when no samples are clipped', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: -0.1,
        rmsDb: -15,
        clippedSamples: 0,
        clippingPercentage: 0,
        silentRegions: [],
        totalSilenceSec: 0,
        silencePercentage: 0,
      });
      const report = await createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels })
        .runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });
      assert.equal(report.checks.find((check) => check.checkId === 'audio_clipping')?.severity, 'pass');
    });

    it('warns when audio approaching clipping threshold', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: -1,
        rmsDb: -15,
        clippedSamples: 0,
        clippingPercentage: 0.01,
        silentRegions: [],
        totalSilenceSec: 0,
        silencePercentage: 0,
      });

      const qa = createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'audio_clipping');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /approaching clipping/);
    });

    it('fails with error when clipping detected', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: 0.5,
        rmsDb: -10,
        clippedSamples: 1000,
        clippingPercentage: 0.5,
        silentRegions: [],
        totalSilenceSec: 0,
        silencePercentage: 0,
      });

      const qa = createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'audio_clipping');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /clipping detected/);
      assert.ok(check?.suggestedCorrection?.includes('Reduce gain'));
    });
  });

  describe('Unwanted Silence Check', () => {
    it('passes when silence within acceptable range', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'unwanted_silence');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /acceptable range/);
    });

    it('warns when moderate silence detected', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: -3,
        rmsDb: -20,
        clippedSamples: 0,
        clippingPercentage: 0,
        silentRegions: [{ startSec: 5, endSec: 10, durationSec: 5 }],
        totalSilenceSec: 5,
        silencePercentage: 6,
      });

      const qa = createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'unwanted_silence');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /Moderate silence/);
    });

    it('fails with error when excessive silence detected', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: -3,
        rmsDb: -20,
        clippedSamples: 0,
        clippingPercentage: 0,
        silentRegions: [{ startSec: 0, endSec: 15, durationSec: 15 }],
        totalSilenceSec: 15,
        silencePercentage: 25,
      });

      const qa = createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'unwanted_silence');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /Excessive silence/);
      assert.ok(check?.suggestedCorrection?.includes('Trim leading/trailing'));
    });
  });

  describe('Subtitle Timing Check', () => {
    it('passes when no timing issues', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_timing');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /valid timing/);
    });

    it('fails with error for overlapping cues', async () => {
      const asset = await registerTestAsset();
      const subtitlePorts = new SimulatedQAAdapter();
      subtitlePorts.checkSubtitles = async () => ({
        totalLines: 10,
        timingIssues: [
          { index: 2, issue: 'overlap', startSec: 5, endSec: 10, expectedStartSec: 8, expectedEndSec: 10 },
        ],
        readabilityIssues: [],
        positioningIssues: [],
      });

      const qa = createTestQAService({ checkSubtitles: subtitlePorts.checkSubtitles });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_timing');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /overlap/);
    });

    it('warns for gap or duration issues', async () => {
      const asset = await registerTestAsset();
      const subtitlePorts = new SimulatedQAAdapter();
      subtitlePorts.checkSubtitles = async () => ({
        totalLines: 10,
        timingIssues: [
          { index: 3, issue: 'gap', startSec: 12, endSec: 14, expectedStartSec: 11, expectedEndSec: 14 },
          { index: 5, issue: 'too_long', startSec: 20, endSec: 28 },
        ],
        readabilityIssues: [],
        positioningIssues: [],
      });

      const qa = createTestQAService({ checkSubtitles: subtitlePorts.checkSubtitles });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_timing');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /timing warning/);
    });
  });

  describe('Subtitle Readability Check', () => {
    it('passes when readability within guidelines', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_readability');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /within guidelines/);
    });

    it('fails with error for too many characters/words', async () => {
      const asset = await registerTestAsset();
      const subtitlePorts = new SimulatedQAAdapter();
      subtitlePorts.checkSubtitles = async () => ({
        totalLines: 10,
        timingIssues: [],
        readabilityIssues: [
          { index: 1, issue: 'too_many_chars', value: 60, threshold: 42 },
          { index: 4, issue: 'too_many_words', value: 12, threshold: 8 },
        ],
        positioningIssues: [],
      });

      const qa = createTestQAService({ checkSubtitles: subtitlePorts.checkSubtitles });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_readability');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /exceeds character/);
      assert.ok(check?.suggestedCorrection?.includes('Split long lines'));
    });

    it('warns for low contrast or small font', async () => {
      const asset = await registerTestAsset();
      const subtitlePorts = new SimulatedQAAdapter();
      subtitlePorts.checkSubtitles = async () => ({
        totalLines: 10,
        timingIssues: [],
        readabilityIssues: [
          { index: 2, issue: 'low_contrast', value: 3.0, threshold: 4.5 },
          { index: 5, issue: 'font_too_small', value: 28, threshold: 36 },
        ],
        positioningIssues: [],
      });

      const qa = createTestQAService({ checkSubtitles: subtitlePorts.checkSubtitles });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_readability');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /readability warning/);
    });
  });

  describe('Subtitle Positioning Check', () => {
    it('passes when positioning within safe area', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_positioning');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /within safe area/);
    });

    it('fails with error when outside safe area', async () => {
      const asset = await registerTestAsset();
      const subtitlePorts = new SimulatedQAAdapter();
      subtitlePorts.checkSubtitles = async () => ({
        totalLines: 10,
        timingIssues: [],
        readabilityIssues: [],
        positioningIssues: [
          { index: 3, issue: 'out_of_safe_area', details: 'Subtitle at 95% from top' },
          { index: 7, issue: 'overlaps_critical_content', details: 'Covers lower-third graphic' },
        ],
      });

      const qa = createTestQAService({ checkSubtitles: subtitlePorts.checkSubtitles });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'subtitle_positioning');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /positioning error/);
      assert.ok(check?.suggestedCorrection?.includes('safe area'));
    });
  });

  describe('Aspect Ratio Check', () => {
    it('passes when aspect ratio matches expected', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({
        projectId: 'test-project',
        targetAssetId: asset.id,
        expectedSpecs: { aspectRatio: '16:9' },
      });

      const check = report.checks.find((c) => c.checkId === 'aspect_ratio');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /matches/);
    });

    it('fails with error when aspect ratio mismatches', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({
        projectId: 'test-project',
        targetAssetId: asset.id,
        expectedSpecs: { aspectRatio: '4:3' },
      });

      const check = report.checks.find((c) => c.checkId === 'aspect_ratio');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /mismatch/);
      assert.ok(check?.suggestedCorrection?.includes('Re-encode'));
    });
  });

  describe('Resolution Check', () => {
    it('passes when resolution matches expected', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({
        projectId: 'test-project',
        targetAssetId: asset.id,
        expectedSpecs: { width: 1920, height: 1080 },
      });

      const check = report.checks.find((c) => c.checkId === 'resolution');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /matches/);
    });

    it('fails with error when resolution mismatches', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({
        projectId: 'test-project',
        targetAssetId: asset.id,
        expectedSpecs: { width: 1280, height: 720 },
      });

      const check = report.checks.find((c) => c.checkId === 'resolution');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /mismatch/);
    });

    it('warns when below minimum without explicit expected', async () => {
      const asset = await registerTestAsset({
        metadata: { width: 640, height: 360 },
      });
      const probePorts = new SimulatedQAAdapter();
      const baseProbeMedia = probePorts.probeMedia.bind(probePorts);
      probePorts.probeMedia = async () => ({
        ...(await baseProbeMedia('')),
        width: 640,
        height: 360,
      });

      const qa = createTestQAService({ probeMedia: probePorts.probeMedia });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'resolution');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /below recommended minimum/);
    });
  });

  describe('Frame Rate Check', () => {
    it('passes when frame rate matches expected', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({
        projectId: 'test-project',
        targetAssetId: asset.id,
        expectedSpecs: { fps: 30 },
      });

      const check = report.checks.find((c) => c.checkId === 'frame_rate');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /matches/);
    });

    it('fails with error when frame rate mismatches', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({
        projectId: 'test-project',
        targetAssetId: asset.id,
        expectedSpecs: { fps: 24 },
      });

      const check = report.checks.find((c) => c.checkId === 'frame_rate');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /mismatch/);
      assert.ok(check?.suggestedCorrection?.includes('Re-encode'));
    });
  });

  describe('Rendering Errors Check', () => {
    it('passes when no dropped frames', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'dropped_frames');
      assert.ok(check);
      assert.equal(check?.severity, 'pass');
      assert.match(check?.message ?? '', /No dropped frames/);
    });

    it('fails with error when dropped frames detected', async () => {
      const asset = await registerTestAsset();
      const renderPorts = new SimulatedQAAdapter();
      renderPorts.checkRenderingErrors = async () => ({
        droppedFrames: 5,
        encodingErrors: [],
        colorSpaceIssues: [],
        syncIssues: [],
      });

      const qa = createTestQAService({ checkRenderingErrors: renderPorts.checkRenderingErrors });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'dropped_frames');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /dropped frame/);
    });

    it('fails with error for encoding errors', async () => {
      const asset = await registerTestAsset();
      const renderPorts = new SimulatedQAAdapter();
      renderPorts.checkRenderingErrors = async () => ({
        droppedFrames: 0,
        encodingErrors: ['Invalid NAL unit', 'Encoder initialization failed'],
        colorSpaceIssues: [],
        syncIssues: [],
      });

      const qa = createTestQAService({ checkRenderingErrors: renderPorts.checkRenderingErrors });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'encoding_errors');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /encoding error/);
    });

    it('warns for color space issues', async () => {
      const asset = await registerTestAsset();
      const renderPorts = new SimulatedQAAdapter();
      renderPorts.checkRenderingErrors = async () => ({
        droppedFrames: 0,
        encodingErrors: [],
        colorSpaceIssues: ['Missing color primaries metadata', 'Transfer function unspecified'],
        syncIssues: [],
      });

      const qa = createTestQAService({ checkRenderingErrors: renderPorts.checkRenderingErrors });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'color_space');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /color space issue/);
    });

    it('fails with error for sync issues exceeding tolerance', async () => {
      const asset = await registerTestAsset();
      const renderPorts = new SimulatedQAAdapter();
      renderPorts.checkRenderingErrors = async () => ({
        droppedFrames: 0,
        encodingErrors: [],
        colorSpaceIssues: [],
        syncIssues: [
          { type: 'audio_video', offsetSec: 0.5 },
        ],
      });

      const qa = createTestQAService({ checkRenderingErrors: renderPorts.checkRenderingErrors });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'sync_issues');
      assert.ok(check);
      assert.equal(check?.severity, 'error');
      assert.match(check?.message ?? '', /sync error/);
    });

    it('warns for minor sync issues within tolerance', async () => {
      const asset = await registerTestAsset();
      const renderPorts = new SimulatedQAAdapter();
      renderPorts.checkRenderingErrors = async () => ({
        droppedFrames: 0,
        encodingErrors: [],
        colorSpaceIssues: [],
        syncIssues: [
          { type: 'subtitle_video', offsetSec: 0.05 },
        ],
      });

      const qa = createTestQAService({ checkRenderingErrors: renderPorts.checkRenderingErrors });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const check = report.checks.find((c) => c.checkId === 'sync_issues');
      assert.ok(check);
      assert.equal(check?.severity, 'warning');
      assert.match(check?.message ?? '', /minor sync issue/);
    });
  });

  describe('Overall Report', () => {
    it('produces pass overall when all checks pass', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      assert.equal(report.overallSeverity, 'pass');
      assert.equal(report.summary.errors, 0);
      assert.equal(report.summary.warnings, 0);
      assert.ok(report.summary.passed > 0);
    });

    it('produces warning overall when any warning present', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: -1,
        rmsDb: -15,
        clippedSamples: 0,
        clippingPercentage: 0.01,
        silentRegions: [],
        totalSilenceSec: 0,
        silencePercentage: 0,
      });

      const qa = createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      assert.equal(report.overallSeverity, 'warning');
      assert.equal(report.summary.errors, 0);
      assert.ok(report.summary.warnings > 0);
    });

    it('produces error overall when any error present', async () => {
      const asset = await registerTestAsset();
      const audioPorts = new SimulatedQAAdapter();
      audioPorts.analyzeAudioLevels = async () => ({
        peakDb: 0.5,
        rmsDb: -10,
        clippedSamples: 1000,
        clippingPercentage: 0.5,
        silentRegions: [],
        totalSilenceSec: 0,
        silencePercentage: 0,
      });

      const qa = createTestQAService({ analyzeAudioLevels: audioPorts.analyzeAudioLevels });
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      assert.equal(report.overallSeverity, 'error');
      assert.ok(report.summary.errors > 0);
    });

    it('stores report in database and registry', async () => {
      const asset = await registerTestAsset();
      const qa = createTestQAService();
      const report = await qa.runQualityAssurance({ projectId: 'test-project', targetAssetId: asset.id });

      const stored = qa.getReport(report.id);
      assert.equal(stored.id, report.id);
      assert.equal(stored.overallSeverity, report.overallSeverity);

      const listed = qa.listReports('test-project');
      assert.ok(listed.length >= 1);
      assert.equal(listed[0]?.id, report.id);
    });
  });

  describe('Local FFmpeg QA adapter', () => {
    it('parses real-tool output against the registered preview instead of using simulated metrics', async () => {
      const asset = await registerTestAsset();
      const invocations: Array<{ executable: string; args: string[] }> = [];
      const runTool: MediaToolRunner = async (executable, args) => {
        invocations.push({ executable, args });
        if (executable === 'ffprobe') {
          if (args.includes('-select_streams')) {
            const stream = args[args.indexOf('-select_streams') + 1];
            return { stdout: JSON.stringify({ streams: stream === 'a' ? [{ index: 1 }] : [] }), stderr: '' };
          }
          return {
            stdout: JSON.stringify({
              format: { duration: '12', size: String(asset.sizeBytes), bit_rate: '900000', format_name: 'mov,mp4' },
              streams: [
                { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, r_frame_rate: '30/1' },
                { codec_type: 'audio', codec_name: 'aac', channels: 2, sample_rate: '48000' },
              ],
            }),
            stderr: '',
          };
        }
        if (args.includes('blackdetect=d=0.1:pix_th=0.1')) {
          return { stdout: '', stderr: '[blackdetect] black_start:2 black_end:3 black_duration:1' };
        }
        if (args.some((arg) => arg.includes('silencedetect='))) {
          return { stdout: '', stderr: 'mean_volume: -20.0 dB\nmax_volume: -1.0 dB\nsilence_start: 2\nsilence_end: 4 | silence_duration: 2\nNumber of samples: 576000\nNumber of samples clipped: 0' };
        }
        return { stdout: '', stderr: '' };
      };
      const qa = new QualityAssuranceService({
        db,
        registry,
        ports: new LocalFFmpegQAAdapter({ assetRoot: tmpDir, runTool }),
        logger: silentLogger,
      });

      const report = await qa.runQualityAssurance({
        projectId: 'test-project',
        targetAssetId: asset.id,
        expectedSpecs: { width: 1280, height: 720, fps: 30 },
      });

      assert.ok(invocations.some((call) => call.executable === 'ffprobe' && call.args.at(-1)?.replaceAll('\\', '/').endsWith(asset.storageRef)));
      assert.equal(report.checks.find((check) => check.checkId === 'resolution')?.severity, 'pass');
      assert.equal(report.checks.find((check) => check.checkId === 'black_frames')?.severity, 'error');
      const blackDetails = report.checks.find((check) => check.checkId === 'black_frames')?.details;
      assert.equal(blackDetails?.blackFrames, 30);
      assert.deepEqual(blackDetails?.blackFrameRanges, [{ startSec: 2, endSec: 3 }]);
      assert.equal(report.checks.find((check) => check.checkId === 'unwanted_silence')?.severity, 'error');
      assert.equal(qa.getReport(report.id).targetAssetId, asset.id);
    });
  });

  describe('DEFAULT_QA_THRESHOLDS', () => {
    it('has all required threshold categories', () => {
      assert.ok(DEFAULT_QA_THRESHOLDS.blackFrame);
      assert.ok(DEFAULT_QA_THRESHOLDS.audioClipping);
      assert.ok(DEFAULT_QA_THRESHOLDS.unwantedSilence);
      assert.ok(DEFAULT_QA_THRESHOLDS.subtitleTiming);
      assert.ok(DEFAULT_QA_THRESHOLDS.subtitleReadability);
      assert.ok(DEFAULT_QA_THRESHOLDS.subtitlePositioning);
      assert.ok(DEFAULT_QA_THRESHOLDS.videoSpecs);
      assert.ok(DEFAULT_QA_THRESHOLDS.rendering);
    });

    it('has sensible default values', () => {
      assert.equal(DEFAULT_QA_THRESHOLDS.blackFrame.maxPercentage, 1.0);
      assert.equal(DEFAULT_QA_THRESHOLDS.audioClipping.maxClippingPercentage, 0.1);
      assert.equal(DEFAULT_QA_THRESHOLDS.unwantedSilence.maxSilencePercentage, 10.0);
      assert.equal(DEFAULT_QA_THRESHOLDS.subtitleReadability.maxCharsPerLine, 42);
      assert.equal(DEFAULT_QA_THRESHOLDS.videoSpecs.minWidth, 720);
      assert.equal(DEFAULT_QA_THRESHOLDS.rendering.maxDroppedFrames, 0);
    });
  });
});
