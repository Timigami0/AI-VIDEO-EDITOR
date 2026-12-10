import type { DatabaseSync } from 'node:sqlite';
import { NotFoundError, SecurityViolationError } from '../../core/errors/domain-error.ts';
import type { Logger } from '../../core/logging/logger.ts';
import { assertSafeIdentifier } from '../../core/security/path-guard.ts';
import { createId, nowIso, SCHEMA_VERSION } from '../../core/types/common.ts';
import type { UniversalAIGateway } from '../ai-gateway/index.ts';
import type { AssetAndModelRegistry } from '../registry/index.ts';
import { DEFAULT_STYLE_PRESETS } from './presets.ts';
import type { StyleProfile, StyleProfilePatch } from './types.ts';

export interface NaturalLanguageStyleResult {
  patch: StyleProfilePatch;
  appliedRules: string[];
  usedAIGateway: boolean;
  updatedProfile?: StyleProfile;
}

const COLOR_KEYWORDS: ReadonlyArray<{ pattern: RegExp; hex: string; label: string }> = [
  { pattern: /\byellow\b/i, hex: '#F5D033', label: 'yellow' },
  { pattern: /\bteal\b|\bcyan\b/i, hex: '#2EE6C5', label: 'teal' },
  { pattern: /\bgreen\b/i, hex: '#4ADE80', label: 'green' },
  { pattern: /\bpink\b/i, hex: '#FF3D9A', label: 'pink' },
  { pattern: /\bwhite\b/i, hex: '#FFFFFF', label: 'white' },
];

/**
 * Deterministic natural-language parser translating common editing instructions
 * into validated StyleProfilePatch mutations without requiring paid LLM calls.
 */
export function parseNaturalLanguageStylePatch(
  instruction: string,
  base: StyleProfile,
): { patch: StyleProfilePatch; appliedRules: string[] } {
  const text = instruction.trim();
  const lower = text.toLowerCase();
  const patch: StyleProfilePatch = {};
  const appliedRules: string[] = [];

  const sub: Partial<StyleProfile['subtitles']> = {};
  const pacing: Partial<StyleProfile['pacing']> = {};
  const zoom: Partial<StyleProfile['zoom']> = {};
  const audio: Partial<StyleProfile['audio']> = {};
  const comp: Partial<StyleProfile['composition']> = {};

  if (/\b(more prominent|larger|bigger)\b.*\b(subtitle|caption)/i.test(text) || /\b(subtitle|caption)s?\b.*\b(more prominent|larger|bigger)\b/i.test(text)) {
    sub.enabled = true;
    sub.fontSize = Math.min(96, base.subtitles.fontSize + 12);
    sub.outlineWidthPx = Math.max(base.subtitles.outlineWidthPx, 5);
    appliedRules.push(`Increased subtitle fontSize to ${sub.fontSize} and outlineWidthPx to ${sub.outlineWidthPx}`);
  }
  if (/\bsmaller\b.*\b(subtitle|caption)/i.test(text)) {
    sub.fontSize = Math.max(36, base.subtitles.fontSize - 10);
    appliedRules.push(`Reduced subtitle fontSize to ${sub.fontSize}`);
  }
  if (/\b(disable|remove|no)\b.*\b(subtitle|caption)s?\b/i.test(text)) {
    sub.enabled = false;
    appliedRules.push('Disabled subtitles');
  }
  for (const c of COLOR_KEYWORDS) {
    if (/\b(subtitle|caption|highlight|word)s?\b/i.test(text) && c.pattern.test(text)) {
      sub.activeWordColor = c.hex;
      appliedRules.push(`Set activeWordColor to ${c.label} (${c.hex})`);
      break;
    }
  }
  if (/\b(no fade|disable fade)\b/i.test(text)) {
    sub.fadeInSeconds = 0;
    appliedRules.push('Disabled caption fade-in');
  }
  if (/\b(fewer words|shorter captions)\b/i.test(text)) {
    sub.wordsPerSegment = Math.max(2, Math.min(3, base.subtitles.wordsPerSegment));
    appliedRules.push(`Set wordsPerSegment to ${sub.wordsPerSegment}`);
  }

  if (/\b(reduce|fewer|less)\b.*\bcut/i.test(text) || /\bcut\w*\b.*\b(fewer|less|slower)\b/i.test(text) || /\bslower pacing\b/i.test(text)) {
    pacing.cuttingFrequency = 'low';
    pacing.minShotDurationSeconds = Math.max(base.pacing.minShotDurationSeconds, 2.5);
    appliedRules.push('Set cuttingFrequency=low and increased minShotDurationSeconds');
  } else if (/\b(faster|more)\b.*\bcut/i.test(text) || /\bcut\w*\b.*\bfaster\b/i.test(text) || /\bfast pacing\b/i.test(text)) {
    pacing.cuttingFrequency = 'high';
    pacing.minShotDurationSeconds = 0.8;
    appliedRules.push('Set cuttingFrequency=high');
  }

  if (/\b(no|remove|disable)\b.*\bzoom/i.test(text) || /\bzoom\b.*\b(off|disabled|none)\b/i.test(text)) {
    zoom.intensity = 'none';
    zoom.smoothZoomEnabled = false;
    appliedRules.push('Disabled zoom effects');
  } else if (/\b(less aggressive|subtle|reduce|lighter)\b.*\bzoom/i.test(text) || /\bzoom\b.*\b(less aggressive|subtle|lighter|gentler)\b/i.test(text)) {
    zoom.intensity = 'subtle';
    zoom.closeupCutScale = 1.06;
    appliedRules.push('Reduced zoom intensity to subtle (1.06x)');
  } else if (/\b(strong|aggressive|punchy)\b.*\bzoom/i.test(text) || /\bzoom\b.*\b(strong|aggressive|punchy)\b/i.test(text)) {
    zoom.intensity = 'aggressive';
    zoom.closeupCutScale = 1.25;
    appliedRules.push('Increased zoom intensity to aggressive');
  }

  if (/\bkeep\b.*\boriginal audio\b/i.test(text) || /\bno (music|bgm)\b/i.test(text)) {
    audio.preserveOriginalSpeech = true;
    audio.backgroundMusicMode = 'none';
    appliedRules.push('Preserved original audio and disabled background music');
  } else if (/\bsubtle\b.*\bmusic\b/i.test(text)) {
    audio.backgroundMusicMode = 'ducked';
    appliedRules.push('Enabled ducked background music mode');
  }

  if (/\bsplit\s*stack\b|\bfacecam below\b/i.test(text)) {
    comp.layoutMode = 'split_stack';
    comp.aspectRatio = '9:16';
    comp.autoFaceReframe = true;
    appliedRules.push('Switched composition layoutMode to split_stack (9:16)');
  } else if (/\bfull\s*frame\b|\bsingle\s*frame\b/i.test(text)) {
    comp.layoutMode = 'single_frame_full';
    appliedRules.push('Switched composition layoutMode to single_frame_full');
  }
  if (lower.includes('16:9') || /\blandscape\b/i.test(text)) {
    comp.aspectRatio = '16:9';
    appliedRules.push('Set aspectRatio to 16:9');
  } else if (lower.includes('9:16') || /\bvertical\b|\bshorts\b|\breels\b/i.test(text)) {
    comp.aspectRatio = '9:16';
    appliedRules.push('Set aspectRatio to 9:16');
  } else if (lower.includes('1:1') || /\bsquare\b/i.test(text)) {
    comp.aspectRatio = '1:1';
    appliedRules.push('Set aspectRatio to 1:1');
  }

  if (Object.keys(sub).length > 0) patch.subtitles = sub;
  if (Object.keys(pacing).length > 0) patch.pacing = pacing;
  if (Object.keys(zoom).length > 0) patch.zoom = zoom;
  if (Object.keys(audio).length > 0) patch.audio = audio;
  if (Object.keys(comp).length > 0) patch.composition = comp;

  return { patch, appliedRules };
}

/**
 * SYSTEM 3: EDITING STYLE INTELLIGENCE
 * Manages versioned, reusable editing style profiles independently from composition engines,
 * and translates natural-language editing preferences into validated style parameters.
 */
export class EditingStyleService {
  private readonly db: DatabaseSync;
  private readonly registry: AssetAndModelRegistry;
  private readonly aiGateway: UniversalAIGateway;
  private readonly logger: Logger;

  constructor(deps: {
    db: DatabaseSync;
    registry: AssetAndModelRegistry;
    aiGateway: UniversalAIGateway;
    logger: Logger;
  }) {
    this.db = deps.db;
    this.registry = deps.registry;
    this.aiGateway = deps.aiGateway;
    this.logger = deps.logger.child({ system: 'style-intelligence' });

    this.registry.registerPromptTemplate({
      name: 'translate_style_nl',
      version: '1.0.0',
      template:
        'Translate natural-language video editing preference "{{instruction}}" relative to current style JSON {{currentStyleJson}} into a JSON StyleProfilePatch.',
      outputSchemaName: 'StyleProfilePatch',
    });
  }

  seedDefaultProfiles(): StyleProfile[] {
    const seeded: StyleProfile[] = [];
    for (const preset of DEFAULT_STYLE_PRESETS) {
      const existing = this.findRow(preset.id, preset.version);
      if (existing) {
        seeded.push(JSON.parse(existing.profile_json) as StyleProfile);
        continue;
      }
      const now = nowIso();
      const full: StyleProfile = { ...preset, createdAt: now, updatedAt: now };
      this.insertProfileRow(full);
      seeded.push(full);
    }
    return seeded;
  }

  createProfile(
    input: Omit<StyleProfile, 'id' | 'version' | 'schemaVersion' | 'createdAt' | 'updatedAt'> & {
      id?: string;
    },
  ): StyleProfile {
    const id = input.id ? assertSafeIdentifier(input.id, 'styleId') : createId('sty');
    const existing = this.db
      .prepare('SELECT MAX(version) AS max_ver FROM style_profiles WHERE id = ?')
      .get(id) as { max_ver: number | null };
    if (existing?.max_ver) {
      throw new SecurityViolationError(`Style profile already exists: ${id} (use updateProfile for new versions)`);
    }

    const now = nowIso();
    const profile: StyleProfile = {
      schemaVersion: SCHEMA_VERSION,
      id,
      version: 1,
      name: input.name,
      description: input.description,
      source: input.source,
      subtitles: { ...input.subtitles },
      pacing: { ...input.pacing },
      zoom: { ...input.zoom },
      transitions: { ...input.transitions },
      color: { ...input.color },
      audio: { ...input.audio },
      composition: { ...input.composition },
      createdAt: now,
      updatedAt: now,
    };

    this.insertProfileRow(profile);
    return profile;
  }

  updateProfile(id: string, patch: StyleProfilePatch): StyleProfile {
    const current = this.getProfile(id);
    const merged = this.applyPatch(current, patch);
    const nextVersion = current.version + 1;
    const now = nowIso();
    const nextProfile: StyleProfile = {
      ...merged,
      version: nextVersion,
      createdAt: current.createdAt,
      updatedAt: now,
    };
    this.insertProfileRow(nextProfile);
    return nextProfile;
  }

  getProfile(id: string, version?: number): StyleProfile {
    const row = version !== undefined ? this.findRow(id, version) : this.findLatestRow(id);
    if (!row) {
      throw new NotFoundError(`Style profile not found: ${id}${version ? `@v${version}` : ''}`);
    }
    return JSON.parse(row.profile_json) as StyleProfile;
  }

  listProfiles(): StyleProfile[] {
    const rows = this.db
      .prepare(
        `SELECT s.profile_json FROM style_profiles s
         INNER JOIN (
           SELECT id, MAX(version) AS max_ver FROM style_profiles GROUP BY id
         ) latest ON s.id = latest.id AND s.version = latest.max_ver
         ORDER BY s.created_at ASC`,
      )
      .all() as Array<{ profile_json: string }>;
    return rows.map((r) => JSON.parse(r.profile_json) as StyleProfile);
  }

  applyPatch(base: StyleProfile, patch: StyleProfilePatch): StyleProfile {
    return {
      ...base,
      name: patch.name ?? base.name,
      description: patch.description ?? base.description,
      subtitles: { ...base.subtitles, ...(patch.subtitles ?? {}) },
      pacing: { ...base.pacing, ...(patch.pacing ?? {}) },
      zoom: { ...base.zoom, ...(patch.zoom ?? {}) },
      transitions: { ...base.transitions, ...(patch.transitions ?? {}) },
      color: { ...base.color, ...(patch.color ?? {}) },
      audio: { ...base.audio, ...(patch.audio ?? {}) },
      composition: { ...base.composition, ...(patch.composition ?? {}) },
      updatedAt: nowIso(),
    };
  }

  /**
   * Translates natural-language editing preferences into validated StyleProfilePatch parameters.
   * Optionally routes through UniversalAIGateway and merges validated AI patches with deterministic rules.
   */
  async translateNaturalLanguage(options: {
    baseStyleId: string;
    instruction: string;
    useAIGateway?: boolean;
    persistNewVersion?: boolean;
  }): Promise<NaturalLanguageStyleResult> {
    const base = this.getProfile(options.baseStyleId);
    const deterministic = parseNaturalLanguageStylePatch(options.instruction, base);
    let finalPatch = deterministic.patch;
    const appliedRules = [...deterministic.appliedRules];
    let usedAIGateway = false;

    if (options.useAIGateway) {
      const gwResult = await this.aiGateway.invoke<Record<string, unknown>>({
        promptName: 'translate_style_nl',
        promptVersion: '1.0.0',
        variables: {
          instruction: options.instruction,
          currentStyleJson: JSON.stringify(base),
        },
        expectJson: true,
        validateOutput: (raw) => {
          if (!raw || typeof raw !== 'object') {
            throw new Error('AI style translation must return a JSON object');
          }
          return raw as Record<string, unknown>;
        },
      });
      usedAIGateway = true;

      // Only accept validated, whitelisted patch fields from AI Gateway responses
      const aiPatch = sanitizePatchObject(gwResult.output);
      if (Object.keys(aiPatch).length > 0) {
        finalPatch = mergePatches(aiPatch, finalPatch);
        appliedRules.push(`Validated structured patch via AI Gateway (${gwResult.providerId})`);
      }
    }

    let updatedProfile: StyleProfile | undefined;
    if (options.persistNewVersion && Object.keys(finalPatch).length > 0) {
      updatedProfile = this.updateProfile(base.id, finalPatch);
      this.logger.info('Persisted updated style profile from NL instruction', {
        styleId: updatedProfile.id,
        version: updatedProfile.version,
        appliedRules,
      });
    }

    return {
      patch: finalPatch,
      appliedRules,
      usedAIGateway,
      ...(updatedProfile ? { updatedProfile } : {}),
    };
  }

  private insertProfileRow(profile: StyleProfile): void {
    this.db
      .prepare(
        `INSERT INTO style_profiles (
          id, version, schema_version, name, description, source, profile_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        profile.id,
        profile.version,
        profile.schemaVersion,
        profile.name,
        profile.description,
        profile.source,
        JSON.stringify(profile),
        profile.createdAt,
        profile.updatedAt,
      );
  }

  private findRow(id: string, version: number): { profile_json: string } | undefined {
    return this.db
      .prepare('SELECT profile_json FROM style_profiles WHERE id = ? AND version = ?')
      .get(id, version) as { profile_json: string } | undefined;
  }

  private findLatestRow(id: string): { profile_json: string } | undefined {
    return this.db
      .prepare(
        'SELECT profile_json FROM style_profiles WHERE id = ? ORDER BY version DESC LIMIT 1',
      )
      .get(id) as { profile_json: string } | undefined;
  }
}

function sanitizePatchObject(raw: Record<string, unknown>): StyleProfilePatch {
  const patch: StyleProfilePatch = {};
  if (raw.subtitles && typeof raw.subtitles === 'object') {
    const s = raw.subtitles as Record<string, unknown>;
    const clean: Partial<StyleProfile['subtitles']> = {};
    if (typeof s.enabled === 'boolean') clean.enabled = s.enabled;
    if (typeof s.fontSize === 'number' && s.fontSize >= 24 && s.fontSize <= 120) clean.fontSize = s.fontSize;
    if (typeof s.activeWordColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(s.activeWordColor)) {
      clean.activeWordColor = s.activeWordColor;
    }
    if (typeof s.wordsPerSegment === 'number' && s.wordsPerSegment >= 1 && s.wordsPerSegment <= 10) {
      clean.wordsPerSegment = s.wordsPerSegment;
    }
    if (Object.keys(clean).length > 0) patch.subtitles = clean;
  }
  if (raw.zoom && typeof raw.zoom === 'object') {
    const z = raw.zoom as Record<string, unknown>;
    if (z.intensity === 'none' || z.intensity === 'subtle' || z.intensity === 'moderate' || z.intensity === 'aggressive') {
      patch.zoom = { intensity: z.intensity };
    }
  }
  if (raw.audio && typeof raw.audio === 'object') {
    const a = raw.audio as Record<string, unknown>;
    if (typeof a.preserveOriginalSpeech === 'boolean') {
      patch.audio = { preserveOriginalSpeech: a.preserveOriginalSpeech };
    }
  }
  return patch;
}

function mergePatches(first: StyleProfilePatch, second: StyleProfilePatch): StyleProfilePatch {
  return {
    ...first,
    ...second,
    ...(first.subtitles || second.subtitles
      ? { subtitles: { ...(first.subtitles ?? {}), ...(second.subtitles ?? {}) } }
      : {}),
    ...(first.pacing || second.pacing
      ? { pacing: { ...(first.pacing ?? {}), ...(second.pacing ?? {}) } }
      : {}),
    ...(first.zoom || second.zoom
      ? { zoom: { ...(first.zoom ?? {}), ...(second.zoom ?? {}) } }
      : {}),
    ...(first.transitions || second.transitions
      ? { transitions: { ...(first.transitions ?? {}), ...(second.transitions ?? {}) } }
      : {}),
    ...(first.color || second.color
      ? { color: { ...(first.color ?? {}), ...(second.color ?? {}) } }
      : {}),
    ...(first.audio || second.audio
      ? { audio: { ...(first.audio ?? {}), ...(second.audio ?? {}) } }
      : {}),
    ...(first.composition || second.composition
      ? { composition: { ...(first.composition ?? {}), ...(second.composition ?? {}) } }
      : {}),
  };
}
