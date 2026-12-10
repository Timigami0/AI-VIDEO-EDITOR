import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../../core/logging/logger.ts';
import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import type { AssetAndModelRegistry } from '../registry/index.ts';
import type {
  EditingStyleService,
  StyleProfile,
  StyleProfilePatch,
} from '../style-intelligence/index.ts';
import {
  prepareObservations,
  trainCVGatedPreferenceModel,
} from './preference-engine.ts';
import type {
  FeedbackObservation,
  FeedbackObservationInput,
  ReferenceAnalysisProfile,
  ReferenceObservedCharacteristics,
  StyleComparisonResult,
  TrainedPreferenceModel,
} from './types.ts';

/**
 * SYSTEM 4: REFERENCE LEARNING SYSTEM
 * Analyses structured reference video observations, compares against reusable styles,
 * records user feedback, updates styles from explicit corrections/preferences,
 * and trains a CV-gated preference model without claiming model retraining.
 */
export class ReferenceLearningService {
  private readonly db: DatabaseSync;
  private readonly registry: AssetAndModelRegistry;
  private readonly styleService: EditingStyleService;
  private readonly logger: Logger;

  constructor(deps: {
    db: DatabaseSync;
    registry: AssetAndModelRegistry;
    styleService: EditingStyleService;
    logger: Logger;
  }) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.styleService = deps.styleService;
    this.logger = deps.logger.child({ system: 'reference-learning' });
  }

  /**
   * Creates and persists a structured ReferenceAnalysisProfile from observed
   * reference video characteristics, matching it against the closest existing StyleProfile.
   */
  async createReferenceProfile(input: {
    projectId: string;
    sourceAssetId: string;
    title: string;
    observed: ReferenceObservedCharacteristics;
  }): Promise<{
    referenceProfile: ReferenceAnalysisProfile;
    comparisons: StyleComparisonResult[];
  }> {
    const existingStyles = this.styleService.listProfiles();
    const comparisons = this.compareWithStyles(input.observed, existingStyles);
    const best = comparisons[0] ?? null;

    const referenceProfile: ReferenceAnalysisProfile = {
      id: createId('ref'),
      schemaVersion: SCHEMA_VERSION,
      sourceAssetId: input.sourceAssetId,
      title: input.title,
      observed: input.observed,
      matchedStyleProfileId: best ? best.styleId : null,
      similarityScore: best ? best.similarityScore : null,
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO reference_profiles (
          id, schema_version, source_asset_id, title, profile_json,
          matched_style_id, similarity_score, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        referenceProfile.id,
        referenceProfile.schemaVersion,
        referenceProfile.sourceAssetId,
        referenceProfile.title,
        JSON.stringify(referenceProfile),
        referenceProfile.matchedStyleProfileId,
        referenceProfile.similarityScore,
        referenceProfile.createdAt,
      );

    await this.registry.registerAsset({
      projectId: input.projectId,
      kind: 'reference_profile',
      fileName: `${referenceProfile.id}.json`,
      mimeType: 'application/json',
      content: Buffer.from(JSON.stringify(referenceProfile, null, 2)),
      parentAssetId: input.sourceAssetId,
      metadata: {
        referenceProfileId: referenceProfile.id,
        matchedStyleId: referenceProfile.matchedStyleProfileId,
      },
    });

    return { referenceProfile, comparisons };
  }

  compareWithStyles(
    observed: ReferenceObservedCharacteristics,
    styles: ReadonlyArray<StyleProfile>,
  ): StyleComparisonResult[] {
    const results: StyleComparisonResult[] = styles.map((style) => {
      let score = 0;
      const maxScore = 7;
      const matchingDimensions: string[] = [];
      const differences: string[] = [];

      if (style.composition.aspectRatio === observed.aspectRatio) {
        score += 1;
        matchingDimensions.push('aspectRatio');
      } else {
        differences.push(`aspectRatio (${style.composition.aspectRatio} vs ${observed.aspectRatio})`);
      }

      if (style.composition.layoutMode === observed.layoutMode) {
        score += 1;
        matchingDimensions.push('layoutMode');
      } else {
        differences.push(`layoutMode (${style.composition.layoutMode} vs ${observed.layoutMode})`);
      }

      if (style.subtitles.enabled === observed.subtitlePresentation.present) {
        score += 1;
        matchingDimensions.push('subtitles.enabled');
      } else {
        differences.push('subtitles.enabled');
      }

      if (
        observed.subtitlePresentation.present &&
        style.subtitles.activeWordColor.toLowerCase() ===
          observed.subtitlePresentation.activeHighlightColorHex.toLowerCase()
      ) {
        score += 1;
        matchingDimensions.push('subtitles.activeWordColor');
      } else if (observed.subtitlePresentation.present) {
        differences.push(
          `activeWordColor (${style.subtitles.activeWordColor} vs ${observed.subtitlePresentation.activeHighlightColorHex})`,
        );
      }

      if (style.pacing.cuttingFrequency === observed.cuttingPattern.frequency) {
        score += 1;
        matchingDimensions.push('pacing.cuttingFrequency');
      } else {
        differences.push(
          `cuttingFrequency (${style.pacing.cuttingFrequency} vs ${observed.cuttingPattern.frequency})`,
        );
      }

      if (style.zoom.intensity === observed.zoomPattern.intensity) {
        score += 1;
        matchingDimensions.push('zoom.intensity');
      } else {
        differences.push(`zoom.intensity (${style.zoom.intensity} vs ${observed.zoomPattern.intensity})`);
      }

      if (style.audio.backgroundMusicMode === observed.audioCharacteristics.backgroundMusicMode) {
        score += 1;
        matchingDimensions.push('audio.backgroundMusicMode');
      } else {
        differences.push('audio.backgroundMusicMode');
      }

      return {
        styleId: style.id,
        styleName: style.name,
        styleVersion: style.version,
        similarityScore: Number((score / maxScore).toFixed(3)),
        matchingDimensions,
        differences,
      };
    });

    return results.sort((a, b) => b.similarityScore - a.similarityScore);
  }

  /**
   * Builds or updates a reusable StyleProfile from a ReferenceAnalysisProfile
   * plus optional explicit user corrections.
   */
  deriveStyleFromReference(
    referenceProfile: ReferenceAnalysisProfile,
    options?: {
      baseStyleId?: string;
      name?: string;
      corrections?: StyleProfilePatch;
    },
  ): StyleProfile {
    const obs = referenceProfile.observed;
    const base = options?.baseStyleId
      ? this.styleService.getProfile(options.baseStyleId)
      : this.styleService.listProfiles()[0];

    const derivedPatch: StyleProfilePatch = {
      subtitles: {
        enabled: obs.subtitlePresentation.present,
        activeWordColor: obs.subtitlePresentation.activeHighlightColorHex,
        baseColor: obs.subtitlePresentation.primaryColorHex,
        positionVerticalPct: obs.subtitlePresentation.positionVerticalPct,
        wordsPerSegment: obs.subtitlePresentation.wordsPerSegment,
        animation: obs.subtitlePresentation.animation,
      },
      pacing: {
        cuttingFrequency: obs.cuttingPattern.frequency,
        punchInOnClosingHook: obs.cuttingPattern.punchInDetected,
        minShotDurationSeconds: obs.shotDuration.minSeconds,
      },
      zoom: {
        intensity: obs.zoomPattern.intensity,
      },
      transitions: {
        primary: obs.transitions,
      },
      color: {
        treatment: obs.colorCharacteristics,
      },
      audio: {
        preserveOriginalSpeech: obs.audioCharacteristics.speechDominant,
        backgroundMusicMode: obs.audioCharacteristics.backgroundMusicMode,
      },
      composition: {
        aspectRatio: obs.aspectRatio,
        layoutMode: obs.layoutMode,
      },
    };

    if (!base) {
      return this.styleService.createProfile({
        name: options?.name ?? `Derived from ${referenceProfile.title}`,
        description: `Style derived from reference ${referenceProfile.id}`,
        source: 'learned_reference',
        subtitles: {
          enabled: obs.subtitlePresentation.present,
          fontFamily: obs.subtitlePresentation.typography || 'Barlow Bold',
          fontSize: 64,
          baseColor: obs.subtitlePresentation.primaryColorHex,
          activeWordColor: obs.subtitlePresentation.activeHighlightColorHex,
          outlineColor: '#000000',
          outlineWidthPx: 4,
          shadowOpacity: 0.4,
          positionVerticalPct: obs.subtitlePresentation.positionVerticalPct,
          alignment: 'bottom_center_safe',
          animation: obs.subtitlePresentation.animation,
          wordsPerSegment: obs.subtitlePresentation.wordsPerSegment,
          maxCharsPerLine: 28,
          pauseBreakSeconds: 0.35,
          captionLeadSeconds: 0.1,
          fadeInSeconds: 0,
          censorProfanity: false,
          stretchFillers: false,
        },
        pacing: {
          cuttingFrequency: obs.cuttingPattern.frequency,
          targetClipSeconds: Math.round(obs.shotDuration.averageSeconds) || 15,
          sentenceBoundaryExtensionSeconds: 5,
          punchInOnClosingHook: obs.cuttingPattern.punchInDetected,
          minShotDurationSeconds: obs.shotDuration.minSeconds,
        },
        zoom: {
          intensity: obs.zoomPattern.intensity,
          closeupCutScale: 1.15,
          smoothZoomEnabled: false,
        },
        transitions: {
          primary: obs.transitions,
          fadeDurationSeconds: 0,
        },
        color: {
          treatment: obs.colorCharacteristics,
          saturation: 1.0,
          contrast: 1.0,
        },
        audio: {
          preserveOriginalSpeech: obs.audioCharacteristics.speechDominant,
          backgroundMusicMode: obs.audioCharacteristics.backgroundMusicMode,
          backgroundMusicGainDb: -24,
          normalizeLoudnessLufs: -16,
        },
        composition: {
          aspectRatio: obs.aspectRatio,
          layoutMode: obs.layoutMode,
          autoFaceReframe: true,
          autoSwitchOnFlatUi: false,
          gameCropWidthRatio: 1.0,
          stackTopHeightPx: 0,
          stackGapPx: 0,
        },
      });
    }

    const withRef = this.styleService.applyPatch(base, derivedPatch);
    const finalProfile = options?.corrections
      ? this.styleService.applyPatch(withRef, options.corrections)
      : withRef;

    return this.styleService.createProfile({
      name: options?.name ?? `Derived from ${referenceProfile.title}`,
      description: `Learned configuration from reference ${referenceProfile.id}`,
      source: 'learned_reference',
      subtitles: finalProfile.subtitles,
      pacing: finalProfile.pacing,
      zoom: finalProfile.zoom,
      transitions: finalProfile.transitions,
      color: finalProfile.color,
      audio: finalProfile.audio,
      composition: finalProfile.composition,
    });
  }

  recordFeedback(input: FeedbackObservationInput): FeedbackObservation {
    const obs: FeedbackObservation = {
      ...input,
      id: createId('fbk'),
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO feedback_observations (
          id, scope_key, project_id, target_id, target_kind, decision,
          features_json, style_tags_json, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        obs.id,
        obs.scopeKey,
        obs.projectId,
        obs.targetId,
        obs.targetKind,
        obs.decision,
        JSON.stringify(obs.features ?? null),
        JSON.stringify(obs.styleTags ?? null),
        obs.notes ?? '',
        obs.createdAt,
      );

    return obs;
  }

  listFeedback(scopeKey: string): FeedbackObservation[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM feedback_observations WHERE scope_key = ? ORDER BY created_at ASC',
      )
      .all(scopeKey) as Array<{
      id: string;
      scope_key: string;
      project_id: string;
      target_id: string;
      target_kind: FeedbackObservation['targetKind'];
      decision: FeedbackObservation['decision'];
      features_json: string;
      style_tags_json: string;
      notes: string;
      created_at: string;
    }>;

    return rows.map((r) => {
      const features = JSON.parse(r.features_json) as FeedbackObservation['features'] | null;
      const styleTags = JSON.parse(r.style_tags_json) as FeedbackObservation['styleTags'] | null;
      return {
        id: r.id,
        scopeKey: r.scope_key,
        projectId: r.project_id,
        targetId: r.target_id,
        targetKind: r.target_kind,
        decision: r.decision,
        ...(features ? { features } : {}),
        ...(styleTags ? { styleTags } : {}),
        ...(r.notes ? { notes: r.notes } : {}),
        createdAt: r.created_at,
      };
    });
  }

  trainPreferenceModel(scopeKey: string): TrainedPreferenceModel {
    const observations = this.listFeedback(scopeKey);
    const model = trainCVGatedPreferenceModel(scopeKey, observations);

    this.db
      .prepare(
        `INSERT INTO preference_models (id, scope_key, schema_version, model_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           model_json = excluded.model_json,
           updated_at = excluded.updated_at`,
      )
      .run(model.id, scopeKey, model.schemaVersion, JSON.stringify(model), model.updatedAt);

    this.logger.info('Evaluated CV-gated preference model from observed feedback', {
      scopeKey,
      ok: model.ok,
      sampleCount: model.sampleCount,
      cvAccuracy: model.cvAccuracy,
      majorityBaseline: model.majorityBaseline,
      discouragedEffects: model.discouragedEffects,
    });

    return model;
  }

  getPreferenceModel(scopeKey: string): TrainedPreferenceModel | null {
    const row = this.db
      .prepare('SELECT model_json FROM preference_models WHERE scope_key = ?')
      .get(scopeKey) as { model_json: string } | undefined;
    return row ? (JSON.parse(row.model_json) as TrainedPreferenceModel) : null;
  }

  /**
   * Summarizes strictly observed style/effect preferences (never inferring unobserved habits).
   */
  summarizeObservedPreferences(scopeKey: string): {
    totalUniqueTargets: number;
    discouragedEffects: string[];
    preferredLayouts: Record<string, { good: number; bad: number }>;
  } {
    const observations = this.listFeedback(scopeKey);
    const { latestByTarget, discouragedEffects } = prepareObservations(observations);
    const preferredLayouts: Record<string, { good: number; bad: number }> = {};

    for (const obs of latestByTarget) {
      const layout = obs.styleTags?.layoutMode;
      if (layout) {
        const entry = preferredLayouts[layout] ?? { good: 0, bad: 0 };
        if (obs.decision === 'good') entry.good += 1;
        else entry.bad += 1;
        preferredLayouts[layout] = entry;
      }
    }

    return {
      totalUniqueTargets: latestByTarget.length,
      discouragedEffects,
      preferredLayouts,
    };
  }
}
