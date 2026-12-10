import { CostPolicyViolationError } from '../../core/errors/domain-error.ts';
import type { Logger } from '../../core/logging/logger.ts';
import type { AuditLogStore } from '../../core/security/audit-log.ts';
import type { CostClassification } from '../../core/types/common.ts';

export interface SpendApprovalToken {
  tokenId: string;
  approvedBy: string;
  scopeProviderId: string;
  maxEstimatedCostUsd: number;
  expiresAtIso: string;
}

export interface CostPolicyConfig {
  allowPaidServices: boolean;
  allowUnknownCost: boolean;
}

export interface CostEvaluationRequest {
  providerId: string;
  operation: string;
  costTier: CostClassification;
  surface?: 'developer_api' | 'consumer_chat' | 'batch_compute' | 'storage' | 'simulated';
  subscriptionScope?: ReadonlyArray<string>;
  estimatedCostUsd?: number;
  approvalToken?: SpendApprovalToken;
  actor?: string;
}

export interface CostDecision {
  allowed: boolean;
  costTier: CostClassification;
  reason: string;
}

/**
 * Enforces zero-spend defaults:
 * - `free` and `free_tier_limited` are eligible (subject to QuotaMonitor).
 * - `existing_subscription` is only valid on its explicitly covered surface.
 * - `paid` and `unknown` are blocked unless explicitly enabled AND accompanied by a valid SpendApprovalToken.
 */
export class CostGuard {
  private readonly policy: CostPolicyConfig;
  private readonly auditLog: AuditLogStore;
  private readonly logger: Logger;

  constructor(policy: CostPolicyConfig, auditLog: AuditLogStore, logger: Logger) {
    this.policy = policy;
    this.auditLog = auditLog;
    this.logger = logger.child({ system: 'cost-guard' });
  }

  evaluate(request: CostEvaluationRequest): CostDecision {
    const actor = request.actor ?? 'system';

    if (request.costTier === 'free' || request.costTier === 'free_tier_limited') {
      return {
        allowed: true,
        costTier: request.costTier,
        reason: `Authorized under ${request.costTier} policy`,
      };
    }

    if (request.costTier === 'existing_subscription') {
      const surface = request.surface ?? 'developer_api';
      const allowedSurfaces = request.subscriptionScope ?? [];
      if (!allowedSurfaces.includes(surface)) {
        return {
          allowed: false,
          costTier: request.costTier,
          reason: `Existing subscription for "${request.providerId}" does not cover surface "${surface}"`,
        };
      }
      return {
        allowed: true,
        costTier: request.costTier,
        reason: `Authorized under existing subscription for surface "${surface}"`,
      };
    }

    if (request.costTier === 'unknown') {
      if (!this.policy.allowUnknownCost) {
        return {
          allowed: false,
          costTier: 'unknown',
          reason: `Unknown cost for provider "${request.providerId}" cannot be treated as free`,
        };
      }
      return this.verifyApprovalToken(request, actor);
    }

    // costTier === 'paid'
    if (!this.policy.allowPaidServices) {
      return {
        allowed: false,
        costTier: 'paid',
        reason: `Paid provider "${request.providerId}" blocked by zero-spend policy`,
      };
    }
    return this.verifyApprovalToken(request, actor);
  }

  assertAuthorized(request: CostEvaluationRequest): CostDecision {
    const decision = this.evaluate(request);
    if (!decision.allowed) {
      this.auditLog.record({
        category: 'cost_guard',
        action: request.operation,
        actor: request.actor ?? 'system',
        outcome: 'blocked',
        details: {
          providerId: request.providerId,
          costTier: request.costTier,
          reason: decision.reason,
        },
      });
      this.logger.warn('CostGuard blocked operation', {
        providerId: request.providerId,
        operation: request.operation,
        costTier: request.costTier,
        reason: decision.reason,
      });
      throw new CostPolicyViolationError(decision.reason, {
        providerId: request.providerId,
        costTier: request.costTier,
      });
    }

    this.auditLog.record({
      category: 'cost_guard',
      action: request.operation,
      actor: request.actor ?? 'system',
      outcome: 'allowed',
      details: {
        providerId: request.providerId,
        costTier: request.costTier,
      },
    });
    return decision;
  }

  private verifyApprovalToken(request: CostEvaluationRequest, _actor: string): CostDecision {
    const token = request.approvalToken;
    if (!token) {
      return {
        allowed: false,
        costTier: request.costTier,
        reason: `Explicit SpendApprovalToken required for "${request.providerId}" (${request.costTier})`,
      };
    }
    if (token.scopeProviderId !== request.providerId) {
      return {
        allowed: false,
        costTier: request.costTier,
        reason: `SpendApprovalToken scoped to "${token.scopeProviderId}", not "${request.providerId}"`,
      };
    }
    if (new Date(token.expiresAtIso).getTime() <= Date.now()) {
      return {
        allowed: false,
        costTier: request.costTier,
        reason: `SpendApprovalToken "${token.tokenId}" has expired`,
      };
    }
    const est = request.estimatedCostUsd ?? 0;
    if (est > token.maxEstimatedCostUsd) {
      return {
        allowed: false,
        costTier: request.costTier,
        reason: `Estimated cost $${est} exceeds approved cap $${token.maxEstimatedCostUsd}`,
      };
    }
    return {
      allowed: true,
      costTier: request.costTier,
      reason: `Authorized by SpendApprovalToken "${token.tokenId}" (${token.approvedBy})`,
    };
  }
}
