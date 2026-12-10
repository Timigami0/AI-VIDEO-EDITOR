import type { DatabaseSync } from 'node:sqlite';
import { createId, nowIso } from '../types/common.ts';
import { redactSecrets } from '../logging/logger.ts';

export interface AuditEntryInput {
  category: 'cost_guard' | 'job_lifecycle' | 'security' | 'ai_gateway' | 'registry' | 'approval';
  action: string;
  actor: string;
  outcome: 'allowed' | 'blocked' | 'succeeded' | 'failed';
  details?: Record<string, unknown>;
}

export interface AuditEntry extends AuditEntryInput {
  id: string;
  createdAt: string;
}

/**
 * Append-only SQLite audit log with automatic secret redaction.
 */
export class AuditLogStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  record(input: AuditEntryInput): AuditEntry {
    const entry: AuditEntry = {
      id: createId('aud'),
      category: input.category,
      action: input.action,
      actor: input.actor,
      outcome: input.outcome,
      details: (redactSecrets(input.details ?? {}) as Record<string, unknown>) ?? {},
      createdAt: nowIso(),
    };

    this.db
      .prepare(
        `INSERT INTO audit_logs (id, category, action, actor, outcome, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.category,
        entry.action,
        entry.actor,
        entry.outcome,
        JSON.stringify(entry.details),
        entry.createdAt,
      );

    return entry;
  }

  listRecent(limit = 50): AuditEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, category, action, actor, outcome, details_json, created_at
         FROM audit_logs ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      category: AuditEntryInput['category'];
      action: string;
      actor: string;
      outcome: AuditEntryInput['outcome'];
      details_json: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      category: row.category,
      action: row.action,
      actor: row.actor,
      outcome: row.outcome,
      details: JSON.parse(row.details_json) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }
}
