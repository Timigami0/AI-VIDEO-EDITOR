import type { DatabaseSync } from 'node:sqlite';
import {
  InvalidStateTransitionError,
  NotFoundError,
} from '../../core/errors/domain-error.ts';
import type { AuditLogStore } from '../../core/security/audit-log.ts';
import { assertSafeIdentifier } from '../../core/security/path-guard.ts';
import { SCHEMA_VERSION, createId, nowIso } from '../../core/types/common.ts';

export const JOB_STATES = [
  'CREATED',
  'VALIDATING',
  'QUEUED',
  'RESOURCE_SELECTION',
  'WAITING_FOR_WORKER',
  'RUNNING',
  'CHECKPOINTING',
  'INTERRUPTED',
  'RECOVERING',
  'AWAITING_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type JobState = (typeof JOB_STATES)[number];

export const JOB_PRIORITIES = ['high', 'normal', 'low'] as const;
export type JobPriority = (typeof JOB_PRIORITIES)[number];

export type JobStageStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'interrupted';

export interface JobStageRecord {
  stageName: string;
  status: JobStageStatus;
  inputAssetIds: string[];
  outputAssetIds: string[];
  providerId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  checkpointId: string | null;
  resourceUsage: {
    wallSeconds: number;
    gpuSeconds: number;
    isEstimated: boolean;
  } | null;
  error: string | null;
}

export interface JobRecord {
  id: string;
  schemaVersion: string;
  projectId: string;
  jobType: string;
  state: JobState;
  priority: JobPriority;
  idempotencyKey: string;
  requiredCapabilities: string[];
  payload: Record<string, unknown>;
  stages: JobStageRecord[];
  latestCheckpointId: string | null;
  assignedProviderId: string | null;
  assignedWorkerId: string | null;
  error: { code: string; message: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateJobInput {
  projectId: string;
  jobType: string;
  priority?: JobPriority;
  idempotencyKey: string;
  requiredCapabilities: string[];
  stageNames: string[];
  payload?: Record<string, unknown>;
}

const ALLOWED_TRANSITIONS: Record<JobState, ReadonlyArray<JobState>> = {
  CREATED: ['VALIDATING', 'CANCELLED'],
  VALIDATING: ['QUEUED', 'FAILED', 'CANCELLED'],
  QUEUED: ['RESOURCE_SELECTION', 'WAITING_FOR_WORKER', 'CANCELLED'],
  RESOURCE_SELECTION: ['WAITING_FOR_WORKER', 'RUNNING', 'QUEUED', 'FAILED', 'CANCELLED'],
  WAITING_FOR_WORKER: ['RESOURCE_SELECTION', 'RUNNING', 'FAILED', 'CANCELLED'],
  RUNNING: [
    'CHECKPOINTING',
    'INTERRUPTED',
    'AWAITING_APPROVAL',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
  ],
  CHECKPOINTING: ['RUNNING', 'INTERRUPTED', 'AWAITING_APPROVAL', 'COMPLETED', 'FAILED'],
  INTERRUPTED: ['RECOVERING', 'QUEUED', 'FAILED', 'CANCELLED'],
  RECOVERING: ['RESOURCE_SELECTION', 'QUEUED', 'FAILED', 'CANCELLED'],
  AWAITING_APPROVAL: ['QUEUED', 'COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

/**
 * Manages durable job state transitions, idempotency deduplication, and stage records.
 */
export class JobStateManager {
  private readonly db: DatabaseSync;
  private readonly auditLog: AuditLogStore;

  constructor(db: DatabaseSync, auditLog: AuditLogStore) {
    this.db = db;
    this.auditLog = auditLog;
  }

  createJob(input: CreateJobInput): { job: JobRecord; deduplicated: boolean } {
    assertSafeIdentifier(input.projectId, 'projectId');
    assertSafeIdentifier(input.idempotencyKey, 'idempotencyKey');

    const existing = this.db
      .prepare('SELECT * FROM jobs WHERE idempotency_key = ?')
      .get(input.idempotencyKey) as JobRow | undefined;
    if (existing) {
      return { job: mapJobRow(existing), deduplicated: true };
    }

    const now = nowIso();
    const stages: JobStageRecord[] = input.stageNames.map((stageName) => ({
      stageName,
      status: 'pending',
      inputAssetIds: [],
      outputAssetIds: [],
      providerId: null,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      resourceUsage: null,
      error: null,
    }));

    const job: JobRecord = {
      id: createId('job'),
      schemaVersion: SCHEMA_VERSION,
      projectId: input.projectId,
      jobType: input.jobType,
      state: 'CREATED',
      priority: input.priority ?? 'normal',
      idempotencyKey: input.idempotencyKey,
      requiredCapabilities: [...input.requiredCapabilities],
      payload: input.payload ?? {},
      stages,
      latestCheckpointId: null,
      assignedProviderId: null,
      assignedWorkerId: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    this.db
      .prepare(
        `INSERT INTO jobs (
          id, schema_version, project_id, job_type, state, priority,
          idempotency_key, required_capabilities_json, payload_json, stages_json,
          latest_checkpoint_id, assigned_provider_id, assigned_worker_id,
          error_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        job.schemaVersion,
        job.projectId,
        job.jobType,
        job.state,
        job.priority,
        job.idempotencyKey,
        JSON.stringify(job.requiredCapabilities),
        JSON.stringify(job.payload),
        JSON.stringify(job.stages),
        job.latestCheckpointId,
        job.assignedProviderId,
        job.assignedWorkerId,
        null,
        job.createdAt,
        job.updatedAt,
      );

    this.auditLog.record({
      category: 'job_lifecycle',
      action: 'job_created',
      actor: 'system',
      outcome: 'succeeded',
      details: { jobId: job.id, projectId: job.projectId, jobType: job.jobType },
    });

    return { job, deduplicated: false };
  }

  getJob(jobId: string): JobRecord {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as JobRow | undefined;
    if (!row) {
      throw new NotFoundError(`Job not found: ${jobId}`, { jobId });
    }
    return mapJobRow(row);
  }

  listJobs(state?: JobState): JobRecord[] {
    const rows = state
      ? (this.db
          .prepare('SELECT * FROM jobs WHERE state = ? ORDER BY created_at ASC')
          .all(state) as unknown as JobRow[])
      : (this.db.prepare('SELECT * FROM jobs ORDER BY created_at ASC').all() as unknown as JobRow[]);
    return rows.map(mapJobRow);
  }

  transition(
    jobId: string,
    nextState: JobState,
    patch?: {
      assignedProviderId?: string | null;
      assignedWorkerId?: string | null;
      latestCheckpointId?: string | null;
      stages?: JobStageRecord[];
      error?: { code: string; message: string } | null;
    },
  ): JobRecord {
    const current = this.getJob(jobId);
    const allowed = ALLOWED_TRANSITIONS[current.state];
    if (!allowed.includes(nextState)) {
      throw new InvalidStateTransitionError(
        `Invalid job state transition: ${current.state} -> ${nextState}`,
        { jobId, from: current.state, to: nextState },
      );
    }

    const updatedAt = nowIso();
    const assignedProviderId =
      patch?.assignedProviderId !== undefined
        ? patch.assignedProviderId
        : current.assignedProviderId;
    const assignedWorkerId =
      patch?.assignedWorkerId !== undefined ? patch.assignedWorkerId : current.assignedWorkerId;
    const latestCheckpointId =
      patch?.latestCheckpointId !== undefined
        ? patch.latestCheckpointId
        : current.latestCheckpointId;
    const stages = patch?.stages ?? current.stages;
    const error = patch?.error !== undefined ? patch.error : current.error;

    this.db
      .prepare(
        `UPDATE jobs SET
          state = ?,
          assigned_provider_id = ?,
          assigned_worker_id = ?,
          latest_checkpoint_id = ?,
          stages_json = ?,
          error_json = ?,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextState,
        assignedProviderId,
        assignedWorkerId,
        latestCheckpointId,
        JSON.stringify(stages),
        error ? JSON.stringify(error) : null,
        updatedAt,
        jobId,
      );

    this.auditLog.record({
      category: 'job_lifecycle',
      action: `transition:${current.state}->${nextState}`,
      actor: 'system',
      outcome: 'succeeded',
      details: { jobId, assignedProviderId },
    });

    return this.getJob(jobId);
  }

  updateStages(jobId: string, stages: JobStageRecord[], latestCheckpointId?: string | null): JobRecord {
    const current = this.getJob(jobId);
    const updatedAt = nowIso();
    const cpId =
      latestCheckpointId !== undefined ? latestCheckpointId : current.latestCheckpointId;

    this.db
      .prepare(
        'UPDATE jobs SET stages_json = ?, latest_checkpoint_id = ?, updated_at = ? WHERE id = ?',
      )
      .run(JSON.stringify(stages), cpId, updatedAt, jobId);

    return this.getJob(jobId);
  }
}

interface JobRow {
  id: string;
  schema_version: string;
  project_id: string;
  job_type: string;
  state: JobState;
  priority: JobPriority;
  idempotency_key: string;
  required_capabilities_json: string;
  payload_json: string;
  stages_json: string;
  latest_checkpoint_id: string | null;
  assigned_provider_id: string | null;
  assigned_worker_id: string | null;
  error_json: string | null;
  created_at: string;
  updated_at: string;
}

function mapJobRow(row: JobRow): JobRecord {
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    projectId: row.project_id,
    jobType: row.job_type,
    state: row.state,
    priority: row.priority,
    idempotencyKey: row.idempotency_key,
    requiredCapabilities: JSON.parse(row.required_capabilities_json) as string[],
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    stages: JSON.parse(row.stages_json) as JobStageRecord[],
    latestCheckpointId: row.latest_checkpoint_id,
    assignedProviderId: row.assigned_provider_id,
    assignedWorkerId: row.assigned_worker_id,
    error: row.error_json ? (JSON.parse(row.error_json) as { code: string; message: string }) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
