# ADR-004: Zero-Spend Cost Guard and Unknown-Cost Denial Policy

**Status:** Accepted  
**Date:** 2026-12-05

## Context
Project policy mandates zero additional recurring expenditure, no silent paid fallbacks, no billing account activation, and explicit separation between consumer subscriptions (Google AI Plus) and developer APIs.

## Decision
- Assign every provider and model operation one of five cost classifications: `free`, `existing_subscription`, `free_tier_limited`, `paid`, or `unknown`.
- Enforce a default policy where `paid` and `unknown` operations are **hard-blocked** by `CostGuard` unless an explicit, scoped `SpendApprovalToken` is provided and `ALLOW_PAID_SERVICES=true`.
- Treat Google AI Plus as consumer-surface only; Gemini Developer API calls are governed strictly by Google AI Studio Free Tier limits via `QuotaMonitor`.
