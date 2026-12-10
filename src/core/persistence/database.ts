import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL,
        storage_backend TEXT NOT NULL,
        storage_ref TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        parent_asset_id TEXT,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(project_id, kind, storage_ref, version)
      );

      CREATE INDEX IF NOT EXISTS idx_assets_project_kind ON assets(project_id, kind);
      CREATE INDEX IF NOT EXISTS idx_assets_hash ON assets(content_hash);

      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        version TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        cost_tier TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(provider_id, model_name, version)
      );

      CREATE TABLE IF NOT EXISTS prompt_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        template TEXT NOT NULL,
        output_schema_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(name, version)
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        project_id TEXT NOT NULL,
        job_type TEXT NOT NULL,
        state TEXT NOT NULL,
        priority TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        required_capabilities_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        stages_json TEXT NOT NULL,
        latest_checkpoint_id TEXT,
        assigned_provider_id TEXT,
        assigned_worker_id TEXT,
        error_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state, priority, created_at);

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        stage_name TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        completed_stages_json TEXT NOT NULL,
        intermediate_asset_ids_json TEXT NOT NULL,
        cursor_state_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_job_seq ON checkpoints(job_id, sequence DESC);

      CREATE TABLE IF NOT EXISTS quota_usage (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        used_amount REAL NOT NULL,
        limit_amount REAL,
        confidence TEXT NOT NULL,
        window_key TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(provider_id, metric, window_key)
      );

      CREATE TABLE IF NOT EXISTS ai_usage_logs (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        prompt_name TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        cached INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cost_tier TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        outcome TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS style_profiles (
        id TEXT NOT NULL,
        version INTEGER NOT NULL,
        schema_version TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        source TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (id, version)
      );

      CREATE TABLE IF NOT EXISTS reference_profiles (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        source_asset_id TEXT NOT NULL,
        title TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        matched_style_id TEXT,
        similarity_score REAL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feedback_observations (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        project_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        decision TEXT NOT NULL,
        features_json TEXT NOT NULL,
        style_tags_json TEXT NOT NULL,
        notes TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_feedback_scope_target
        ON feedback_observations(scope_key, target_id, created_at);

      CREATE TABLE IF NOT EXISTS preference_models (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL UNIQUE,
        schema_version TEXT NOT NULL,
        model_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS video_analyses (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        project_id TEXT NOT NULL,
        source_asset_id TEXT NOT NULL,
        analyzer_mode TEXT NOT NULL,
        report_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_video_analyses_project
        ON video_analyses(project_id, source_asset_id);

      CREATE TABLE IF NOT EXISTS editing_plans (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        project_id TEXT NOT NULL,
        analysis_id TEXT NOT NULL,
        style_profile_id TEXT NOT NULL,
        style_profile_version INTEGER NOT NULL,
        plan_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (analysis_id) REFERENCES video_analyses(id) ON DELETE CASCADE
      );
    `,
  },
];

/**
 * Opens the SQLite database (file-backed or `:memory:`), enables WAL & foreign keys,
 * and applies versioned schema migrations idempotently.
 */
export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const getApplied = db.prepare('SELECT version FROM schema_migrations WHERE version = ?');
  const markApplied = db.prepare(
    'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
  );

  for (const migration of MIGRATIONS) {
    const existing = getApplied.get(migration.version) as { version: number } | undefined;
    if (!existing) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(migration.sql);
        markApplied.run(migration.version, new Date().toISOString());
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    }
  }

  return db;
}
