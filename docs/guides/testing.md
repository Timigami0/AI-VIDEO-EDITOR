# Testing Guide

## Commands

```powershell
# Static typecheck
npm run typecheck

# Full automated test suite (Node built-in test runner)
npm test

# Verify Shared Documentation System completeness
npm run docs:verify
```

## Test Coverage Areas (Phase 2)
1. **Configuration & Security:** `.env` parsing, invalid config rejection, path traversal prevention (`safeResolvePath`), secret redaction in structured logs.
2. **Cost Guard:** Blocking `paid` and `unknown` providers, blocking `existing_subscription` on uncovered surfaces (e.g., Google AI Plus on developer API), allowing explicit `SpendApprovalToken` only when enabled and within cap/expiry.
3. **Asset & Model Registry:** Registering/retrieving versioned assets, refusing to overwrite `original_video`, keeping binary payloads out of SQLite.
4. **Universal AI Gateway:** Mock provider invocation (`isSimulated: true`), prompt template rendering, response caching, malformed JSON rejection.
5. **Resource Manager, WAKE–WORK–SLEEP & Checkpoint Recovery:** Idle `SLEEP` mode (`activeWorkers === 0`), job lifecycle transitions, idempotency deduplication, queuing without consuming GPU when free workers are unavailable, blocking paid fallbacks, and mid-job worker interruption -> checkpoint recovery on replacement worker without repeating completed stages.
