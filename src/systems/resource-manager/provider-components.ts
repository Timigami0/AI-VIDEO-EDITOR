import type { DatabaseSync } from 'node:sqlite';
import {
  createId,
  nowIso,
  type CostClassification,
  type LimitConfidence,
} from '../../core/types/common.ts';
import type {
  AvailabilityReport,
  ProviderDescriptor,
  WorkerAdapter,
} from '../cloud-workers/index.ts';
import type { CostGuard, SpendApprovalToken } from '../cost-guard/index.ts';
import type { JobRecord } from './job-lifecycle.ts';

/**
 * 1. Provider Registry — tracks worker compute providers and their descriptors.
 */
export class ProviderRegistry {
  private readonly adapters = new Map<string, WorkerAdapter>();

  register(adapter: WorkerAdapter): void {
    this.adapters.set(adapter.descriptor.id, adapter);
  }

  get(providerId: string): WorkerAdapter | undefined {
    return this.adapters.get(providerId);
  }

  listAdapters(): WorkerAdapter[] {
    return [...this.adapters.values()];
  }

  listDescriptors(): ProviderDescriptor[] {
    return this.listAdapters().map((a) => a.descriptor);
  }
}

/**
 * 2. Capability Matcher — filters providers matching all required capabilities.
 */
export class CapabilityMatcher {
  match(
    adapters: ReadonlyArray<WorkerAdapter>,
    requiredCapabilities: ReadonlyArray<string>,
  ): WorkerAdapter[] {
    return adapters.filter((adapter) =>
      requiredCapabilities.every((cap) => adapter.descriptor.capabilities.includes(cap)),
    );
  }
}

/**
 * 3. Availability Checker — queries real adapter evidence without fabricating status.
 */
export class AvailabilityChecker {
  async checkAll(adapters: ReadonlyArray<WorkerAdapter>): Promise<Map<string, AvailabilityReport>> {
    const results = new Map<string, AvailabilityReport>();
    for (const adapter of adapters) {
      const report = await adapter.checkAvailability();
      results.set(adapter.descriptor.id, report);
    }
    return results;
  }
}

export interface QuotaSnapshot {
  providerId: string;
  metric: string;
  usedAmount: number;
  limitAmount: number | null;
  confidence: LimitConfidence;
  windowKey: string;
  updatedAt: string;
}

/**
 * 4. Quota Monitor — distinguishes known, estimated, and unknown limits.
 */
export class QuotaMonitor {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  recordUsage(input: {
    providerId: string;
    metric: string;
    delta: number;
    limitAmount: number | null;
    confidence: LimitConfidence;
    windowKey: string;
  }): QuotaSnapshot {
    const existing = this.getSnapshot(input.providerId, input.metric, input.windowKey);
    const updatedAt = nowIso();
    if (existing) {
      const nextUsed = existing.usedAmount + input.delta;
      this.db
        .prepare(
          `UPDATE quota_usage SET used_amount = ?, limit_amount = ?, confidence = ?, updated_at = ?
           WHERE provider_id = ? AND metric = ? AND window_key = ?`,
        )
        .run(
          nextUsed,
          input.limitAmount,
          input.confidence,
          updatedAt,
          input.providerId,
          input.metric,
          input.windowKey,
        );
      return { ...existing, usedAmount: nextUsed, limitAmount: input.limitAmount, updatedAt };
    }

    const id = createId('qta');
    this.db
      .prepare(
        `INSERT INTO quota_usage (
          id, provider_id, metric, used_amount, limit_amount, confidence, window_key, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.providerId,
        input.metric,
        input.delta,
        input.limitAmount,
        input.confidence,
        input.windowKey,
        updatedAt,
      );

    return {
      providerId: input.providerId,
      metric: input.metric,
      usedAmount: input.delta,
      limitAmount: input.limitAmount,
      confidence: input.confidence,
      windowKey: input.windowKey,
      updatedAt,
    };
  }

  getSnapshot(providerId: string, metric: string, windowKey: string): QuotaSnapshot | null {
    const row = this.db
      .prepare(
        'SELECT * FROM quota_usage WHERE provider_id = ? AND metric = ? AND window_key = ?',
      )
      .get(providerId, metric, windowKey) as
      | {
          provider_id: string;
          metric: string;
          used_amount: number;
          limit_amount: number | null;
          confidence: LimitConfidence;
          window_key: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;
    return {
      providerId: row.provider_id,
      metric: row.metric,
      usedAmount: row.used_amount,
      limitAmount: row.limit_amount,
      confidence: row.confidence,
      windowKey: row.window_key,
      updatedAt: row.updated_at,
    };
  }

  hasHeadroom(providerId: string, metric: string, windowKey: string): boolean {
    const snap = this.getSnapshot(providerId, metric, windowKey);
    if (!snap || snap.limitAmount === null) return true;
    return snap.usedAmount < snap.limitAmount;
  }
}

const COST_PRIORITY: Record<CostClassification, number> = {
  free: 1,
  existing_subscription: 2,
  free_tier_limited: 3,
  paid: 4,
  unknown: 5,
};

export interface ProviderSelectionOutcome {
  selected: WorkerAdapter | null;
  action: 'DISPATCH' | 'WAIT_IN_QUEUE';
  rejectedReasons: Array<{ providerId: string; reason: string }>;
}

/**
 * 8. Fallback Manager — prioritizes free providers, blocks paid/unknown fallbacks,
 * and returns `WAIT_IN_QUEUE` when no free eligible worker is available.
 */
export class FallbackManager {
  private readonly costGuard: CostGuard;

  constructor(costGuard: CostGuard) {
    this.costGuard = costGuard;
  }

  selectProvider(params: {
    capableAdapters: ReadonlyArray<WorkerAdapter>;
    availability: Map<string, AvailabilityReport>;
    approvalToken?: SpendApprovalToken;
  }): ProviderSelectionOutcome {
    const sorted = [...params.capableAdapters].sort(
      (a, b) => COST_PRIORITY[a.descriptor.costTier] - COST_PRIORITY[b.descriptor.costTier],
    );

    const rejectedReasons: Array<{ providerId: string; reason: string }> = [];

    for (const adapter of sorted) {
      const desc = adapter.descriptor;

      // Never dispatch unattended jobs to interactive-only providers
      if (desc.executionMode === 'interactive_manual') {
        rejectedReasons.push({
          providerId: desc.id,
          reason: 'Provider only supports interactive manual execution, not unattended dispatch',
        });
        continue;
      }

      const costDecision = this.costGuard.evaluate({
        providerId: desc.id,
        operation: 'worker.dispatch',
        costTier: desc.costTier,
        surface: desc.isSimulated ? 'simulated' : 'batch_compute',
        ...(params.approvalToken ? { approvalToken: params.approvalToken } : {}),
      });

      if (!costDecision.allowed) {
        rejectedReasons.push({ providerId: desc.id, reason: costDecision.reason });
        continue;
      }

      const avail = params.availability.get(desc.id);
      if (!avail || avail.status !== 'available') {
        rejectedReasons.push({
          providerId: desc.id,
          reason: avail?.reason ?? `Provider status is "${avail?.status ?? 'unknown'}"`,
        });
        continue;
      }

      return {
        selected: adapter,
        action: 'DISPATCH',
        rejectedReasons,
      };
    }

    return {
      selected: null,
      action: 'WAIT_IN_QUEUE',
      rejectedReasons,
    };
  }
}

export interface AnalyticsSummary {
  totalJobs: number;
  byState: Record<string, number>;
  activeWorkers: number;
  totalCompletedStages: number;
  totalSkippedStages: number;
}

/**
 * 9. Resource Analytics — summarizes job throughput, active workers, and checkpoint reuse.
 */
export class ResourceAnalytics {
  summarize(jobs: ReadonlyArray<JobRecord>, adapters: ReadonlyArray<WorkerAdapter>): AnalyticsSummary {
    const byState: Record<string, number> = {};
    let totalCompletedStages = 0;
    let totalSkippedStages = 0;

    for (const job of jobs) {
      byState[job.state] = (byState[job.state] ?? 0) + 1;
      for (const stage of job.stages) {
        if (stage.status === 'completed') totalCompletedStages += 1;
        if (stage.status === 'skipped') totalSkippedStages += 1;
      }
    }

    const activeWorkers = adapters.reduce((sum, a) => sum + a.getActiveWorkerCount(), 0);

    return {
      totalJobs: jobs.length,
      byState,
      activeWorkers,
      totalCompletedStages,
      totalSkippedStages,
    };
  }
}
