import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { CostPolicyViolationError } from '../../src/core/errors/domain-error.ts';
import { StructuredLogger } from '../../src/core/logging/logger.ts';
import { openDatabase } from '../../src/core/persistence/database.ts';
import { AuditLogStore } from '../../src/core/security/audit-log.ts';
import { CostGuard } from '../../src/systems/cost-guard/index.ts';

describe('Cost Guard Policy Enforcement', () => {
  let db: DatabaseSync;
  let auditLog: AuditLogStore;
  const silentLogger = new StructuredLogger('error', () => {});

  beforeEach(() => {
    db = openDatabase(':memory:');
    auditLog = new AuditLogStore(db);
  });

  afterEach(() => {
    db.close();
  });

  it('allows free and free_tier_limited operations', () => {
    const guard = new CostGuard(
      { allowPaidServices: false, allowUnknownCost: false },
      auditLog,
      silentLogger,
    );

    const freeDecision = guard.assertAuthorized({
      providerId: 'simulated-worker',
      operation: 'worker.run',
      costTier: 'free',
    });
    assert.equal(freeDecision.allowed, true);

    const limitedDecision = guard.assertAuthorized({
      providerId: 'kaggle-batch-gpu',
      operation: 'worker.run',
      costTier: 'free_tier_limited',
    });
    assert.equal(limitedDecision.allowed, true);
  });

  it('blocks paid and unknown cost tiers by default and audits the block', () => {
    const guard = new CostGuard(
      { allowPaidServices: false, allowUnknownCost: false },
      auditLog,
      silentLogger,
    );

    assert.throws(
      () =>
        guard.assertAuthorized({
          providerId: 'paid-cloud-gpu',
          operation: 'worker.dispatch',
          costTier: 'paid',
          estimatedCostUsd: 1.5,
        }),
      CostPolicyViolationError,
    );

    assert.throws(
      () =>
        guard.assertAuthorized({
          providerId: 'mystery-api',
          operation: 'ai.generate',
          costTier: 'unknown',
        }),
      CostPolicyViolationError,
    );

    const entries = auditLog.listRecent(10);
    assert.equal(entries.filter((e) => e.outcome === 'blocked').length, 2);
  });

  it('prevents treating Google AI Plus consumer subscription as unlimited developer API access', () => {
    const guard = new CostGuard(
      { allowPaidServices: false, allowUnknownCost: false },
      auditLog,
      silentLogger,
    );

    assert.throws(
      () =>
        guard.assertAuthorized({
          providerId: 'google-ai-plus',
          operation: 'ai.generate',
          costTier: 'existing_subscription',
          surface: 'developer_api',
          subscriptionScope: ['consumer_chat'],
        }),
      CostPolicyViolationError,
    );

    const allowed = guard.assertAuthorized({
      providerId: 'google-ai-plus',
      operation: 'chat.session',
      costTier: 'existing_subscription',
      surface: 'consumer_chat',
      subscriptionScope: ['consumer_chat'],
    });
    assert.equal(allowed.allowed, true);
  });

  it('allows paid operations only with allowPaidServices=true and a valid scoped SpendApprovalToken', () => {
    const guard = new CostGuard(
      { allowPaidServices: true, allowUnknownCost: false },
      auditLog,
      silentLogger,
    );

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const ok = guard.assertAuthorized({
      providerId: 'paid-render-api',
      operation: 'render.export',
      costTier: 'paid',
      estimatedCostUsd: 0.5,
      approvalToken: {
        tokenId: 'tok-1',
        approvedBy: 'user',
        scopeProviderId: 'paid-render-api',
        maxEstimatedCostUsd: 1.0,
        expiresAtIso: futureIso,
      },
    });
    assert.equal(ok.allowed, true);

    assert.throws(
      () =>
        guard.assertAuthorized({
          providerId: 'paid-render-api',
          operation: 'render.export',
          costTier: 'paid',
          estimatedCostUsd: 2.0,
          approvalToken: {
            tokenId: 'tok-1',
            approvedBy: 'user',
            scopeProviderId: 'paid-render-api',
            maxEstimatedCostUsd: 1.0,
            expiresAtIso: futureIso,
          },
        }),
      CostPolicyViolationError,
    );
  });
});
