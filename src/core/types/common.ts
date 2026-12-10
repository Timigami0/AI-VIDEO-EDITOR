import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = '1.0.0' as const;

export const COST_CLASSIFICATIONS = [
  'free',
  'existing_subscription',
  'free_tier_limited',
  'paid',
  'unknown',
] as const;

export type CostClassification = (typeof COST_CLASSIFICATIONS)[number];

export const EXECUTION_MODES = [
  'simulated',
  'local_lightweight',
  'unattended_batch',
  'interactive_manual',
] as const;

export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const LIMIT_CONFIDENCE = ['known', 'estimated', 'unknown'] as const;
export type LimitConfidence = (typeof LIMIT_CONFIDENCE)[number];

export type IsoTimestamp = string;

export function nowIso(): IsoTimestamp {
  return new Date().toISOString();
}

export function createId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}
