import type { DatabaseSync } from 'node:sqlite';
import { NotFoundError } from '../../core/errors/domain-error.ts';
import type { Logger } from '../../core/logging/logger.ts';
import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import type { UniversalAIGateway } from '../ai-gateway/index.ts';
import {
  blendMomentScore,
  predictMomentPreference,
  type ReferenceLearningService,
} from '../reference-learning/index.ts';
import type { AssetAndModelRegistry } from '../registry/index.ts';
import type { ResourceManager } from '../resource-manager/index.ts';
import type {
  EditingStyleService,
  StyleProfile,
} from '../style-intelligence/index.ts';
import {
  alignSentenceEnd,
  checkMultimodalAgreement,
  groupWordsIntoSubtitleLines,
  scoreAudioMoment,
  SimulatedVideoUnderstandingAdapter,
  type VideoUnderstandingPorts,
} from './analyzers.ts';
import type {
  EditingPlan,
  HighlightCandidate,
  SceneVisualType,
  TimelineSegmentPlan,
  VideoAnalysisReport,
} from './contracts.ts';

/**
 * SYSTEM 5: VIDEO UNDERSTANDING PIPELINE & EDITING-PLAN GENERATOR
 * Orchestrates metadata probe, audio feature/event extraction, word-level transcription,
 * scene segmentation, highlight ranking, and AI-Gateway-backed EditingPlan generation.
 */
export class VideoUnderstandingPipeline {
  private readonly db: DatabaseSync;
  private readonly registry: AssetAndModelRegistry;
  private readonly aiGateway: UniversalAIGateway;
  private readonly resourceManager: ResourceManager;
  private readonly styleService: EditingStyleService;
  private readonly referenceLearning: ReferenceLearningService;
  private readonly ports: VideoUnderstandingPorts;
  private readonly logger: Logger;

  constructor(deps: {
    db: DatabaseSync;
    registry: AssetAndModelRegistry;
    aiGateway: UniversalAIGateway;
    resourceManager: ResourceManager;
    styleService: EditingStyleService;
    referenceLearning: ReferenceLearningService;
    ports?: VideoUnderstandingPorts;
    logger: Logger;
  }) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.aiGateway = deps.aiGateway;
    this.resourceManager = deps.resourceManager;
    this.styleService = deps.styleService;
    this.referenceLearning = deps.referenceLearning;
    this.ports = deps.ports ?? new SimulatedVideoUnderstandingAdapter();
    this.logger = deps.logger.child({ system: 'video-understanding' });

    this.registry.registerPromptTemplate({
      name: 'generate_editing_plan',
      version: '1.0.0',
      template:
        'Generate a structured JSON EditingPlan summary with `suggestedTitle` and `segmentRationales` for video summary {{summaryJson}}, style {{styleName}}, and user instructions "{{instructions}}".',
      outputSchemaName: 'EditingPlanAIDraft',
    });
  }

  /**
   * Executes the modular Video Understanding Pipeline on a registered video asset.
   * When `dispatchViaWorker: true`, submits and dispatches a WAKE-WORK-SLEEP job via ResourceManager.
   */
  async analyzeVideo(options: {
    projectId: string;
    sourceAssetId: string;
    preferenceScopeKey?: string;
    dispatchViaWorker?: boolean;
  }): Promise<VideoAnalysisReport> {
    const asset = this.registry.getAssetById(options.sourceAssetId);

    if (options.dispatchViaWorker) {
      this.resourceManager.submitJob({
        projectId: options.projectId,
        jobType: 'video_understanding_analysis',
        idempotencyKey: `vup_${asset.id}_${asset.contentHash.slice(0, 12)}`,
        requiredCapabilities: ['cpu'],
        stageNames: ['probe_metadata', 'analyze_audio', 'transcribe_words', 'detect_scenes'],
        payload: { inputAssetIds: [asset.id] },
      });
      await this.resourceManager.dispatchNextJob();
    }

    const metadata = await this.ports.probeMetadata(asset.storageRef);
    const audioFeatures = await this.ports.analyzeAudio(asset.storageRef, metadata);
    const transcriptWords = await this.ports.transcribeWords(asset.storageRef, metadata);
    const scenes = await this.ports.detectScenes(asset.storageRef, metadata);

    const prefModel = options.preferenceScopeKey
      ? this.referenceLearning.getPreferenceModel(options.preferenceScopeKey)
      : null;

    const highlights: HighlightCandidate[] = [];
    for (let i = 0; i < audioFeatures.length; i++) {
      const chunk = audioFeatures[i]!;
      const baseScore = scoreAudioMoment(chunk.loudnessZ, chunk.events);
      const isCandidate =
        chunk.loudnessZ >= 1.5 ||
        Math.max(chunk.events.shout, chunk.events.laugh) >= 0.4 ||
        i === audioFeatures.length - 1;

      if (!isCandidate) continue;

      const matchingScene = scenes.find(
        (s) => s.startSec <= chunk.endSec && s.endSec >= chunk.startSec,
      );
      const peakSec = Number((chunk.startSec + chunk.peakOffsetSec).toFixed(2));
      const rawStart = Math.max(0, peakSec - 6);
      const rawTargetEnd = Math.min(metadata.durationSec, peakSec + 10);
      const suggestedEndSec = alignSentenceEnd(
        transcriptWords,
        rawTargetEnd,
        10,
        metadata.durationSec,
      );

      const tasteScore = prefModel
        ? predictMomentPreference(prefModel, {
            loudnessZ: chunk.loudnessZ,
            shoutScore: chunk.events.shout,
            laughScore: chunk.events.laugh,
            crowdScore: chunk.events.crowd,
            reactScore: chunk.events.react,
            meanDb: chunk.meanDb,
            peakDb: chunk.peakDb,
          })
        : null;

      const reasons: string[] = [`loudnessZ=${chunk.loudnessZ}`];
      if (chunk.events.shout >= 0.2) reasons.push(`shout=${chunk.events.shout}`);
      if (chunk.events.laugh >= 0.2) reasons.push(`laugh=${chunk.events.laugh}`);
      if (matchingScene?.faceDetected) reasons.push('face_present');

      highlights.push({
        id: createId('hl'),
        startSec: Number(rawStart.toFixed(2)),
        endSec: Number(rawTargetEnd.toFixed(2)),
        peakSec,
        score: baseScore,
        tasteScore,
        blendedScore: blendMomentScore(baseScore, prefModel, tasteScore),
        reasons,
        suggestedEndSec,
      });
    }

    highlights.sort((a, b) => b.blendedScore - a.blendedScore);

    const flatUiDur = scenes
      .filter((s) => s.visualType === 'flat_ui_map_menu')
      .reduce((sum, s) => sum + (s.endSec - s.startSec), 0);
    const flatUiRatio =
      metadata.durationSec > 0 ? Number((flatUiDur / metadata.durationSec).toFixed(3)) : 0;

    const spokenDur = transcriptWords.reduce((sum, w) => sum + (w.endSec - w.startSec), 0);
    const speechCoverageRatio =
      metadata.durationSec > 0
        ? Number(Math.min(1, spokenDur / metadata.durationSec).toFixed(3))
        : 0;

    const dominantVisualType: SceneVisualType = scenes[0]?.visualType ?? 'unknown';
    const transcriptPreview = transcriptWords.map((w) => w.text).join(' ');

    const report: VideoAnalysisReport = {
      id: createId('van'),
      schemaVersion: SCHEMA_VERSION,
      projectId: options.projectId,
      sourceAssetId: asset.id,
      analyzerMode: this.ports.analyzerMode,
      metadata,
      audioFeatures,
      transcriptWords,
      scenes,
      highlights,
      summary: {
        overview: `Analyzed ${metadata.durationSec}s video (${metadata.width}x${metadata.height}). Speech preview: "${transcriptPreview.slice(0, 100)}"`,
        keyTopics: [],
        dominantVisualType,
        speechCoverageRatio,
        flatUiRatio,
      },
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO video_analyses (id, schema_version, project_id, source_asset_id, analyzer_mode, report_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.id,
        report.schemaVersion,
        report.projectId,
        report.sourceAssetId,
        report.analyzerMode,
        JSON.stringify(report),
        report.createdAt,
      );

    await this.registry.registerAsset({
      projectId: options.projectId,
      kind: 'transcript',
      fileName: `${report.id}_transcript.json`,
      mimeType: 'application/json',
      content: Buffer.from(JSON.stringify(transcriptWords, null, 2)),
      parentAssetId: asset.id,
      metadata: { analysisId: report.id, analyzerMode: report.analyzerMode },
    });

    this.logger.info('Completed Video Understanding analysis', {
      analysisId: report.id,
      projectId: options.projectId,
      analyzerMode: report.analyzerMode,
      highlightCount: highlights.length,
    });

    return report;
  }

  getAnalysis(analysisId: string): VideoAnalysisReport {
    const row = this.db
      .prepare('SELECT report_json FROM video_analyses WHERE id = ?')
      .get(analysisId) as { report_json: string } | undefined;
    if (!row) {
      throw new NotFoundError(`Video analysis not found: ${analysisId}`);
    }
    return JSON.parse(row.report_json) as VideoAnalysisReport;
  }

  /**
   * Generates a structured EditingPlan routed strictly through UniversalAIGateway,
   * combining video analysis, reusable StyleProfile, user instructions, and observed preferences.
   */
  async generateEditingPlan(options: {
    analysisId: string;
    styleProfileId: string;
    userInstructions: string;
    preferenceScopeKey?: string;
    applyInstructionToStyle?: boolean;
  }): Promise<EditingPlan> {
    const analysis = this.getAnalysis(options.analysisId);
    let style: StyleProfile = this.styleService.getProfile(options.styleProfileId);

    if (options.userInstructions.trim().length > 0) {
      const translated = await this.styleService.translateNaturalLanguage({
        baseStyleId: style.id,
        instruction: options.userInstructions,
        useAIGateway: true,
        persistNewVersion: options.applyInstructionToStyle ?? false,
      });
      if (translated.updatedProfile) {
        style = translated.updatedProfile;
      } else if (Object.keys(translated.patch).length > 0) {
        style = this.styleService.applyPatch(style, translated.patch);
      }
    }

    const observedPrefs = options.preferenceScopeKey
      ? this.referenceLearning.summarizeObservedPreferences(options.preferenceScopeKey)
      : { discouragedEffects: [] as string[] };

    const aiDraft = await this.aiGateway.invoke<{
      suggestedTitle?: string;
      segmentRationales?: string[];
    }>({
      promptName: 'generate_editing_plan',
      promptVersion: '1.0.0',
      variables: {
        summaryJson: JSON.stringify(analysis.summary),
        styleName: style.name,
        instructions: options.userInstructions || 'Follow selected style profile cleanly.',
      },
      expectJson: true,
      validateOutput: (raw) => {
        if (!raw || typeof raw !== 'object') {
          throw new Error('Editing plan AI draft must be a JSON object');
        }
        return raw as { suggestedTitle?: string; segmentRationales?: string[] };
      },
    });

    const timelineSegments: TimelineSegmentPlan[] = analysis.scenes.map((scene, idx) => {
      const effectiveLayout =
        style.composition.autoSwitchOnFlatUi && scene.visualType === 'flat_ui_map_menu'
          ? 'single_frame_full'
          : style.composition.layoutMode;

      const requestedZoom = style.zoom.intensity;
      const safeZoom = observedPrefs.discouragedEffects.includes(`zoom:${requestedZoom}`)
        ? 'none'
        : requestedZoom;

      const alignedEnd = alignSentenceEnd(
        analysis.transcriptWords,
        scene.endSec,
        style.pacing.sentenceBoundaryExtensionSeconds,
        analysis.metadata.durationSec,
      );

      return {
        segmentId: `seg_${idx + 1}`,
        sourceStartSec: scene.startSec,
        sourceEndSec: Math.min(analysis.metadata.durationSec, alignedEnd),
        layoutMode: effectiveLayout,
        zoomIntensity: safeZoom,
        transitionIn: style.transitions.primary,
        captionsEnabled: style.subtitles.enabled,
        rationale:
          aiDraft.output.segmentRationales?.[idx] ??
          `Scene ${scene.visualType} mapped to ${effectiveLayout} using ${style.name}`,
      };
    });

    const subtitleTrack = style.subtitles.enabled
      ? groupWordsIntoSubtitleLines(analysis.transcriptWords, {
          maxWordsPerLine: style.subtitles.wordsPerSegment,
          maxCharsPerLine: style.subtitles.maxCharsPerLine,
          pauseBreakSec: style.subtitles.pauseBreakSeconds,
        })
      : [];

    const transcriptText = analysis.transcriptWords.map((w) => w.text).join(' ');
    const multimodalNote = checkMultimodalAgreement(analysis.summary.flatUiRatio, transcriptText);
    const multimodalNotes = multimodalNote ? [multimodalNote] : [];

    const totalDur = timelineSegments.reduce(
      (sum, s) => sum + Math.max(0, s.sourceEndSec - s.sourceStartSec),
      0,
    );

    const plan: EditingPlan = {
      id: createId('pln'),
      schemaVersion: SCHEMA_VERSION,
      projectId: analysis.projectId,
      analysisId: analysis.id,
      styleProfileId: style.id,
      styleProfileVersion: style.version,
      userInstructions: options.userInstructions,
      timelineSegments,
      subtitleTrack,
      suggestedTitle:
        typeof aiDraft.output.suggestedTitle === 'string' && aiDraft.output.suggestedTitle.trim()
          ? aiDraft.output.suggestedTitle.slice(0, 100)
          : `${style.name} Draft (${analysis.projectId})`,
      multimodalNotes,
      discouragedEffectsAvoided: observedPrefs.discouragedEffects,
      estimatedDurationSec: Number(totalDur.toFixed(2)),
      requiresHumanApproval: true,
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO editing_plans (
          id, schema_version, project_id, analysis_id, style_profile_id, style_profile_version, plan_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        plan.id,
        plan.schemaVersion,
        plan.projectId,
        plan.analysisId,
        plan.styleProfileId,
        plan.styleProfileVersion,
        JSON.stringify(plan),
        plan.createdAt,
      );

    this.logger.info('Generated structured EditingPlan', {
      planId: plan.id,
      analysisId: plan.analysisId,
      styleId: plan.styleProfileId,
      styleVersion: plan.styleProfileVersion,
      segmentCount: plan.timelineSegments.length,
    });

    return plan;
  }

  getEditingPlan(planId: string): EditingPlan {
    const row = this.db
      .prepare('SELECT plan_json FROM editing_plans WHERE id = ?')
      .get(planId) as { plan_json: string } | undefined;
    if (!row) {
      throw new NotFoundError(`EditingPlan not found: ${planId}`);
    }
    return JSON.parse(row.plan_json) as EditingPlan;
  }
}
