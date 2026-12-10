import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createId, nowIso } from '../../core/types/common.ts';

export interface CheckpointRecord {
  id: string;
  jobId: string;
  stageName: string;
  sequence: number;
  completedStages: string[];
  intermediateAssetIds: string[];
  cursorState: Record<string, unknown>;
  contentHash: string;
  createdAt: string;
}

/**
 * Saves and validates atomic stage checkpoints so interrupted jobs
 * resume cleanly without repeating completed stages.
 */
export class CheckpointManager {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  saveCheckpoint(input: {
    jobId: string;
    stageName: string;
    completedStages: string[];
    intermediateAssetIds: string[];
    cursorState: Record<string, unknown>;
  }): CheckpointRecord {
    const seqRow = this.db
      .prepare('SELECT MAX(sequence) AS max_seq FROM checkpoints WHERE job_id = ?')
      .get(input.jobId) as { max_seq: number | null };

    const sequence = (seqRow?.max_seq ?? 0) + 1;
    const uniqueCompleted = [...new Set(input.completedStages)];
    const uniqueAssets = [...new Set(input.intermediateAssetIds)];
    const canonicalPayload = JSON.stringify({
      jobId: input.jobId,
      stageName: input.stageName,
      sequence,
      completedStages: uniqueCompleted,
      intermediateAssetIds: uniqueAssets,
      cursorState: input.cursorState,
    });
    const contentHash = createHash('sha256').update(canonicalPayload).digest('hex');

    const record: CheckpointRecord = {
      id: createId('chk'),
      jobId: input.jobId,
      stageName: input.stageName,
      sequence,
      completedStages: uniqueCompleted,
      intermediateAssetIds: uniqueAssets,
      cursorState: input.cursorState,
      contentHash,
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO checkpoints (
          id, job_id, stage_name, sequence, completed_stages_json,
          intermediate_asset_ids_json, cursor_state_json, content_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.jobId,
        record.stageName,
        record.sequence,
        JSON.stringify(record.completedStages),
        JSON.stringify(record.intermediateAssetIds),
        JSON.stringify(record.cursorState),
        record.contentHash,
        record.createdAt,
      );

    return record;
  }

  getLatestCheckpoint(jobId: string): CheckpointRecord | null {
    const row = this.db
      .prepare('SELECT * FROM checkpoints WHERE job_id = ? ORDER BY sequence DESC LIMIT 1')
      .get(jobId) as CheckpointRow | undefined;

    if (!row) return null;

    const completedStages = JSON.parse(row.completed_stages_json) as string[];
    const intermediateAssetIds = JSON.parse(row.intermediate_asset_ids_json) as string[];
    const cursorState = JSON.parse(row.cursor_state_json) as Record<string, unknown>;

    const expectedHash = createHash('sha256')
      .update(
        JSON.stringify({
          jobId: row.job_id,
          stageName: row.stage_name,
          sequence: row.sequence,
          completedStages,
          intermediateAssetIds,
          cursorState,
        }),
      )
      .digest('hex');

    if (expectedHash !== row.content_hash) {
      return null;
    }

    return {
      id: row.id,
      jobId: row.job_id,
      stageName: row.stage_name,
      sequence: row.sequence,
      completedStages,
      intermediateAssetIds,
      cursorState,
      contentHash: row.content_hash,
      createdAt: row.created_at,
    };
  }

  listCheckpoints(jobId: string): CheckpointRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM checkpoints WHERE job_id = ? ORDER BY sequence ASC')
      .all(jobId) as unknown as CheckpointRow[];
    return rows.map((row) => ({
      id: row.id,
      jobId: row.job_id,
      stageName: row.stage_name,
      sequence: row.sequence,
      completedStages: JSON.parse(row.completed_stages_json) as string[],
      intermediateAssetIds: JSON.parse(row.intermediate_asset_ids_json) as string[],
      cursorState: JSON.parse(row.cursor_state_json) as Record<string, unknown>,
      contentHash: row.content_hash,
      createdAt: row.created_at,
    }));
  }

  computeRemainingStages(allStageNames: string[], checkpoint: CheckpointRecord | null): string[] {
    if (!checkpoint) return [...allStageNames];
    const done = new Set(checkpoint.completedStages);
    return allStageNames.filter((name) => !done.has(name));
  }
}

interface CheckpointRow {
  id: string;
  job_id: string;
  stage_name: string;
  sequence: number;
  completed_stages_json: string;
  intermediate_asset_ids_json: string;
  cursor_state_json: string;
  content_hash: string;
  created_at: string;
}
