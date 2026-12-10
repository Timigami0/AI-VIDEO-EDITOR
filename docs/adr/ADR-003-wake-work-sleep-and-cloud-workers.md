# ADR-003: WAKE–WORK–SLEEP Execution and Cloud Worker Strategy

**Status:** Accepted  
**Date:** 2026-12-05

## Context
Heavy AI/video processing must run on free remote compute under a strict scale-to-zero model without violating provider Terms of Service.

## Verified Findings
- **Kaggle Notebooks:** Provides ~30+ hours/week free GPU (rolling weekly limit) and officially supports headless batch execution via `kaggle kernels push` ("Commit" mode), shutting down automatically when done. Prohibits continuous web server/tunnel hosting.
- **Google Colab (Free Tier):** Unannounced dynamic GPU quotas, ~90-minute idle timeout, **prohibits unattended background execution and anti-idle scripts**.

## Decision
- Model every worker provider with an explicit `executionMode`: `simulated`, `local_lightweight`, `unattended_batch`, or `interactive_manual`.
- Classify **Kaggle** as the primary `unattended_batch` free GPU worker candidate.
- Classify **Google Colab (Free)** strictly as `interactive_manual` (never automated unattended execution).
- Enforce `activeWorkers === 0` whenever the job queue is empty (SLEEP state), and queue jobs safely (`WAITING_FOR_WORKER`) rather than falling back to paid compute.
