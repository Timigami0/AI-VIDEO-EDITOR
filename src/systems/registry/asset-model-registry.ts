import type { DatabaseSync } from 'node:sqlite';
import { NotFoundError, SecurityViolationError } from '../../core/errors/domain-error.ts';
import type { AuditLogStore } from '../../core/security/audit-log.ts';
import { assertSafeIdentifier, validateMediaExtension } from '../../core/security/path-guard.ts';
import {
  SCHEMA_VERSION,
  createId,
  nowIso,
  type CostClassification,
} from '../../core/types/common.ts';
import type { AssetStoragePort, StorageBackendKind } from './storage-port.ts';

export const ASSET_KINDS = [
  'original_video',
  'audio',
  'transcript',
  'subtitles',
  'reference_video',
  'reference_profile',
  'style_profile',
  'intermediate_render',
  'preview_video',
  'final_export',
  'quality_report',
  'project_config',
] as const;

export type AssetKind = (typeof ASSET_KINDS)[number];

export interface AssetRecord {
  id: string;
  schemaVersion: string;
  projectId: string;
  kind: AssetKind;
  version: number;
  storageBackend: StorageBackendKind;
  storageRef: string;
  mimeType: string;
  sizeBytes: number;
  contentHash: string;
  parentAssetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface RegisterAssetInput {
  projectId: string;
  kind: AssetKind;
  fileName: string;
  mimeType: string;
  content?: Buffer;
  storageBackend?: StorageBackendKind;
  storageRef?: string;
  sizeBytes?: number;
  contentHash?: string;
  parentAssetId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ModelRecord {
  id: string;
  providerId: string;
  modelName: string;
  version: string;
  capabilities: string[];
  costTier: CostClassification;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface PromptTemplateRecord {
  id: string;
  name: string;
  version: string;
  template: string;
  outputSchemaName: string;
  createdAt: string;
}

const KIND_TO_DRIVE_FOLDER: Record<AssetKind, string> = {
  original_video: 'ORIGINALS',
  audio: 'AUDIO',
  transcript: 'TRANSCRIPTS',
  subtitles: 'TRANSCRIPTS',
  reference_video: 'REFERENCES',
  reference_profile: 'REFERENCES',
  style_profile: 'STYLES',
  intermediate_render: 'INTERMEDIATE',
  preview_video: 'PREVIEWS',
  final_export: 'EXPORTS',
  quality_report: 'REPORTS',
  project_config: 'PROJECTS',
};

/**
 * Central registry for media assets, AI models, and versioned prompt templates.
 * Large binary payloads are stored via `AssetStoragePort`; SQLite holds metadata only.
 */
export class AssetAndModelRegistry {
  private readonly db: DatabaseSync;
  private readonly storage: AssetStoragePort;
  private readonly auditLog: AuditLogStore;

  constructor(db: DatabaseSync, storage: AssetStoragePort, auditLog: AuditLogStore) {
    this.db = db;
    this.storage = storage;
    this.auditLog = auditLog;
  }

  async registerAsset(input: RegisterAssetInput): Promise<AssetRecord> {
    assertSafeIdentifier(input.projectId, 'projectId');
    validateMediaExtension(input.fileName);

    const latestRow = this.db
      .prepare(
        `SELECT MAX(version) AS max_ver FROM assets
         WHERE project_id = ? AND kind = ?`,
      )
      .get(input.projectId, input.kind) as { max_ver: number | null };

    const nextVersion = (latestRow?.max_ver ?? 0) + 1;
    const assetId = createId('ast');
    const folder = KIND_TO_DRIVE_FOLDER[input.kind];
    const safeFileName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const defaultRef = `APPLICATIONS/VIDEO-EDITOR/${folder}/${input.projectId}/v${nextVersion}_${safeFileName}`;

    let storageBackend: StorageBackendKind = input.storageBackend ?? this.storage.backendKind;
    let storageRef = input.storageRef ?? defaultRef;
    let sizeBytes = input.sizeBytes ?? 0;
    let contentHash = input.contentHash ?? '';

    // Set once this call starts writing a new export file, so a failure can remove it again.
    let newExportRef: string | null = null;
    if (input.content) {
      const writeOnce = input.kind === 'original_video' || input.kind === 'final_export';
      if (writeOnce && (await this.storage.exists(storageRef))) {
        throw new SecurityViolationError(`Refusing to overwrite an existing ${input.kind} asset`, {
          storageRef,
        });
      }
      if (input.kind === 'final_export') newExportRef = storageRef;
      const receipt = await this.storage.put(storageRef, input.content).catch(async (error: unknown) => {
        if (newExportRef) await this.storage.delete(newExportRef);
        throw error;
      });
      storageBackend = receipt.storageBackend;
      storageRef = receipt.storageRef;
      sizeBytes = receipt.sizeBytes;
      contentHash = receipt.contentHash;
    } else if (!storageRef || !contentHash) {
      throw new SecurityViolationError(
        'Either `content` buffer or (`storageRef` + `contentHash`) must be supplied',
      );
    }

    const record: AssetRecord = {
      id: assetId,
      schemaVersion: SCHEMA_VERSION,
      projectId: input.projectId,
      kind: input.kind,
      version: nextVersion,
      storageBackend,
      storageRef,
      mimeType: input.mimeType,
      sizeBytes,
      contentHash,
      parentAssetId: input.parentAssetId ?? null,
      metadata: input.metadata ?? {},
      createdAt: nowIso(),
    };

    try {
      this.db
        .prepare(
          `INSERT INTO assets (
            id, schema_version, project_id, kind, version,
            storage_backend, storage_ref, mime_type, size_bytes, content_hash,
            parent_asset_id, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.schemaVersion,
          record.projectId,
          record.kind,
          record.version,
          record.storageBackend,
          record.storageRef,
          record.mimeType,
          record.sizeBytes,
          record.contentHash,
          record.parentAssetId,
          JSON.stringify(record.metadata),
          record.createdAt,
        );
    } catch (error) {
      if (newExportRef) await this.storage.delete(newExportRef);
      throw error;
    }

    this.auditLog.record({
      category: 'registry',
      action: 'register_asset',
      actor: 'system',
      outcome: 'succeeded',
      details: {
        assetId: record.id,
        projectId: record.projectId,
        kind: record.kind,
        version: record.version,
        storageBackend: record.storageBackend,
      },
    });

    return record;
  }

  getAssetById(id: string): AssetRecord {
    const row = this.db
      .prepare('SELECT * FROM assets WHERE id = ?')
      .get(id) as AssetRow | undefined;
    if (!row) {
      throw new NotFoundError(`Asset not found: ${id}`, { assetId: id });
    }
    return mapAssetRow(row);
  }

  listProjectAssets(projectId: string, kind?: AssetKind): AssetRecord[] {
    const rows = kind
      ? (this.db
          .prepare(
            'SELECT * FROM assets WHERE project_id = ? AND kind = ? ORDER BY version ASC, created_at ASC',
          )
          .all(projectId, kind) as unknown as AssetRow[])
      : (this.db
          .prepare('SELECT * FROM assets WHERE project_id = ? ORDER BY created_at ASC')
          .all(projectId) as unknown as AssetRow[]);

    return rows.map(mapAssetRow);
  }

  findAssetByHash(projectId: string, kind: AssetKind, contentHash: string): AssetRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM assets WHERE project_id = ? AND kind = ? AND content_hash = ? ORDER BY version DESC LIMIT 1',
      )
      .get(projectId, kind, contentHash) as AssetRow | undefined;
    return row ? mapAssetRow(row) : null;
  }

  async readAssetContent(assetId: string): Promise<Buffer> {
    const asset = this.getAssetById(assetId);
    return this.storage.get(asset.storageRef);
  }

  registerModel(input: {
    providerId: string;
    modelName: string;
    version: string;
    capabilities: string[];
    costTier: CostClassification;
    metadata?: Record<string, unknown>;
  }): ModelRecord {
    const existing = this.db
      .prepare('SELECT * FROM models WHERE provider_id = ? AND model_name = ? AND version = ?')
      .get(input.providerId, input.modelName, input.version) as ModelRow | undefined;

    if (existing) {
      return mapModelRow(existing);
    }

    const record: ModelRecord = {
      id: createId('mdl'),
      providerId: input.providerId,
      modelName: input.modelName,
      version: input.version,
      capabilities: [...input.capabilities],
      costTier: input.costTier,
      metadata: input.metadata ?? {},
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO models (id, provider_id, model_name, version, capabilities_json, cost_tier, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.providerId,
        record.modelName,
        record.version,
        JSON.stringify(record.capabilities),
        record.costTier,
        JSON.stringify(record.metadata),
        record.createdAt,
      );

    return record;
  }

  listModels(capability?: string): ModelRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM models ORDER BY created_at ASC')
      .all() as unknown as ModelRow[];
    const models = rows.map(mapModelRow);
    return capability ? models.filter((m) => m.capabilities.includes(capability)) : models;
  }

  registerPromptTemplate(input: {
    name: string;
    version: string;
    template: string;
    outputSchemaName: string;
  }): PromptTemplateRecord {
    const existing = this.db
      .prepare('SELECT * FROM prompt_templates WHERE name = ? AND version = ?')
      .get(input.name, input.version) as PromptRow | undefined;
    if (existing) {
      return {
        id: existing.id,
        name: existing.name,
        version: existing.version,
        template: existing.template,
        outputSchemaName: existing.output_schema_name,
        createdAt: existing.created_at,
      };
    }

    const record: PromptTemplateRecord = {
      id: createId('prm'),
      name: input.name,
      version: input.version,
      template: input.template,
      outputSchemaName: input.outputSchemaName,
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO prompt_templates (id, name, version, template, output_schema_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.name,
        record.version,
        record.template,
        record.outputSchemaName,
        record.createdAt,
      );

    return record;
  }

  getPromptTemplate(name: string, version: string): PromptTemplateRecord {
    const row = this.db
      .prepare('SELECT * FROM prompt_templates WHERE name = ? AND version = ?')
      .get(name, version) as PromptRow | undefined;
    if (!row) {
      throw new NotFoundError(`Prompt template not found: ${name}@${version}`);
    }
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      template: row.template,
      outputSchemaName: row.output_schema_name,
      createdAt: row.created_at,
    };
  }
}

interface AssetRow {
  id: string;
  schema_version: string;
  project_id: string;
  kind: AssetKind;
  version: number;
  storage_backend: StorageBackendKind;
  storage_ref: string;
  mime_type: string;
  size_bytes: number;
  content_hash: string;
  parent_asset_id: string | null;
  metadata_json: string;
  created_at: string;
}

interface ModelRow {
  id: string;
  provider_id: string;
  model_name: string;
  version: string;
  capabilities_json: string;
  cost_tier: CostClassification;
  metadata_json: string;
  created_at: string;
}

interface PromptRow {
  id: string;
  name: string;
  version: string;
  template: string;
  output_schema_name: string;
  created_at: string;
}

function mapAssetRow(row: AssetRow): AssetRecord {
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    projectId: row.project_id,
    kind: row.kind,
    version: row.version,
    storageBackend: row.storage_backend,
    storageRef: row.storage_ref,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    contentHash: row.content_hash,
    parentAssetId: row.parent_asset_id,
    metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

function mapModelRow(row: ModelRow): ModelRecord {
  return {
    id: row.id,
    providerId: row.provider_id,
    modelName: row.model_name,
    version: row.version,
    capabilities: JSON.parse(row.capabilities_json) as string[],
    costTier: row.cost_tier,
    metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}
