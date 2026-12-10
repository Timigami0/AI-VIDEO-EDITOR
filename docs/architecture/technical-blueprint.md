# AI Lab — Technical Blueprint (Phase 1)

**Version:** 1.0.0  
**Status:** Approved Baseline for Phase 2 Implementation  
**Architecture Style:** Modular Monolith (Control Plane) + Portable Stateless Batch Workers (Data/Compute Plane)

---

## 1. Environment Assessment Summary

See [environment-assessment.md](./environment-assessment.md) for full hardware, runtime, and tool inventory. Key constraints driving this design:
- Windows 11 laptop (`i5-6300U`, 2 cores, 16 GB RAM, integrated Intel HD 520 GPU, 114 GB free SSD) acts strictly as **development & control centre**.
- Node.js `v22.23.1` (`ia32`) + `npm 12.2.3` + `git 2.52.0` are installed; Python and FFmpeg are not installed locally; `C:\Users\PC\Documents\AI-VIDEO-EDITOR` starts empty.
- Reference tutorial video is not currently present in the workspace; its exact editing workflow must be confirmed once supplied by the user.

---

## 2. Proposed Technology Stack & Justification

| Layer | Choice | Justification |
| :--- | :--- | :--- |
| **Control Plane Language & Runtime** | **TypeScript (strict) on Node.js v22 LTS** | Node.js v22 is already installed locally; supports native `node:test`, built-in `node:sqlite`, and native TypeScript type-stripping; zero Docker requirement; seamless compatibility with free-tier serverless/web hosts (Cloudflare Workers, Vercel, Render) requiring **no credit card**. |
| **Local Persistence (Phase 2–5)** | **SQLite via `node:sqlite` (`DatabaseSync`, WAL mode)** behind a repository interface | Built directly into Node.js v22 (zero native `node-gyp` build issues on Windows `ia32`). Stores metadata, job state, checkpoints, asset refs, style profiles, and audit logs. Easily swapped in Phase 6 for Cloudflare D1 / Turso / Postgres + Google Drive JSON backup. |
| **Validation & Schema Contracts** | **Versioned TypeScript interfaces + lightweight zero-dep runtime validators** | Eliminates unnecessary dependency bloat while guaranteeing runtime validation of external worker payloads, AI responses, file paths, and configurations. |
| **AI Gateway Adapters** | **Provider-agnostic adapter pattern** (`MockAIProvider`, `GeminiAIStudioAdapter`, future adapters) | Decouples application logic from Gemini/OpenAI/local models. Enforces Cost Guard checks, prompt versioning, structured JSON output validation, retry/timeout, and response caching. |
| **Cloud Worker Runtime (Phase 4+)** | **Python 3.11+ batch runner + FFmpeg + Whisper** (plus Node.js if composition runs on worker) | Kaggle/Colab provide Python + CUDA GPUs natively. Workers communicate via a strict JSON job/result/checkpoint contract (`v1`) over Drive/staging artifacts. |
| **Composition Engine (Phase 4)** | **Primary: HyperFrames (Apache 2.0)** behind `CompositionEngine` port; **Remotion** evaluated as optional adapter | HyperFrames is Apache 2.0 for any team size and generates plain HTML/CSS/GSAP timelines well-suited for AI editing plans. Remotion (free for <= 3 employees) will only be added if the user's tutorial specifically requires React/Remotion features. Avoids duplicating both engines. |
| **Primary Asset Storage (Phase 6)** | **Google Drive API v3** (OAuth 2.0 + resumable uploads) | Uses the user's existing ~1 TB Drive storage. Local filesystem adapter (`LocalAssetStore`) implements the same `AssetStoragePort` for local Phase 2–5 testing. |
| **Testing** | **`node:test` + `node:assert/strict`** + `tsc --noEmit` | Fast, zero-overhead unit and integration testing runnable locally in milliseconds. |

---

## 3. Final Project Folder Structure

```text
AI-VIDEO-EDITOR/
├── .env.example                      # Sanitized environment variable template (never commit .env)
├── .gitignore                        # Ignores .env, node_modules, local data/tmp, coverage
├── package.json                      # Scripts: typecheck, test, start, docs:verify
├── tsconfig.json                     # Strict TypeScript compiler configuration
├── README.md                         # Project overview & quickstart
│
├── docs/                             # SYSTEM 11: Shared Documentation System
│   ├── README.md                     # Documentation index
│   ├── adr/                          # Architecture Decision Records
│   │   ├── ADR-001-modular-monolith-stack.md
│   │   ├── ADR-002-composition-engine-hyperframes-vs-remotion.md
│   │   ├── ADR-003-wake-work-sleep-and-cloud-workers.md
│   │   └── ADR-004-zero-spend-cost-guard.md
│   ├── architecture/
│   │   ├── environment-assessment.md
│   │   └── technical-blueprint.md
│   ├── guides/
│   │   ├── installation.md
│   │   ├── configuration.md
│   │   ├── testing.md
│   │   └── recovery-procedures.md
│   ├── providers/
│   │   └── free-tier-limitations.md
│   └── progress/
│       └── changelog.md
│
├── src/
│   ├── index.ts                      # Application bootstrap & composition root
│   ├── core/                         # Cross-cutting foundation
│   │   ├── config/                   # Env loading, validation, security defaults
│   │   ├── errors/                   # Standardized typed domain errors
│   │   ├── logging/                  # Structured logger with secret redaction
│   │   ├── security/                 # Path traversal guard, input validation, audit log
│   │   ├── persistence/              # SQLite DB connection, migrations, repositories
│   │   └── types/                    # Shared primitive types, IDs, Result types
│   │
│   ├── systems/                      # The 11 Approved Systems (strict module boundaries)
│   │   ├── resource-manager/         # SYSTEM 1: Registry, Matcher, Availability, Quota, Scheduler, Fallback, Analytics
│   │   ├── cost-guard/               # SYSTEM 1/3 Policy: Cost classification, Zero-spend enforcement, Approval tokens
│   │   ├── ai-gateway/               # SYSTEM 2: Provider adapters, Prompt registry, Caching, Usage tracking
│   │   ├── style-intelligence/       # SYSTEM 3: Versioned style profiles, NL-to-style translation (Phase 3)
│   │   ├── reference-learning/       # SYSTEM 4: Reference video analysis & preference updates (Phase 3)
│   │   ├── video-understanding/      # SYSTEM 5: Metadata, audio, transcript, scene segmentation (Phase 3)
│   │   ├── quality-assurance/        # SYSTEM 6: Automated video/audio/subtitle checks & reports (Phase 5)
│   │   ├── approval-workflow/        # SYSTEM 7: Plan/preview review, feedback, final approval gate (Phase 5)
│   │   ├── cloud-workers/            # SYSTEM 8: Portable worker contract, SimulatedWorker, Kaggle/Colab adapters
│   │   ├── registry/                 # SYSTEM 9: Asset & Model Registry + StoragePort (Local & Drive)
│   │   ├── optimiser/                # SYSTEM 10: Analysis cache, partial rerender, CPU/GPU routing (Phase 4)
│   │   └── documentation/            # SYSTEM 11: Doc manifest & health verifier
│   │
│   └── apps/
│       └── video-editor/             # First Application: AI Video Editor workflows & CLI/HTTP control plane
│           ├── workflows/
│           └── api/                  # Lightweight local/cloud HTTP control-plane handlers (Phase 5)
│
├── workers/                          # Portable Cloud Worker runtimes (Python/FFmpeg templates, Phase 4)
│   └── python-batch/                 # Kaggle/Colab compatible job runner (Phase 4)
│
└── tests/                            # Automated test suites mirroring src/
    ├── unit/
    ├── integration/
    └── fixtures/
```

---

## 4. Architecture and Module Boundaries

Every system under `src/systems/` exposes a narrow `index.ts` barrel containing its public service interface, DTOs, and port interfaces. Cross-system calls **must** go through public service interfaces (never importing another system's internal repository or SQL tables).

| System | Owns | Depends On | Never Owns / Must Not Do |
| :--- | :--- | :--- | :--- |
| **1. Resource Manager** | Provider Registry, Capability Matcher, Availability Checker, Quota Monitor, Job Scheduler, Checkpoint Manager, Fallback Manager, Resource Analytics, Job State Manager | `CostGuard`, `PortableWorkerPort`, Persistence | Does not execute heavy media processing directly; never invents provider availability. |
| **Cost Guard** | Cost classification (`free`, `existing_subscription`, `free_tier_limited`, `paid`, `unknown`), policy enforcement, spend-approval audit | Config, Audit Log | Never treats `unknown` as `free`; never silently authorizes paid fallback. |
| **2. Universal AI Gateway** | AI Provider Adapters, Model Selection, Prompt Templates & Versioning, Structured Output Validation, Retry/Timeout, Response Cache, Usage Tracking | `CostGuard`, `AssetAndModelRegistry` | Applications never call Gemini/vendor SDKs directly. |
| **3. Editing Style Intelligence** | Versioned `StyleProfile`, parameter schema, NL preference parser | `AIGateway`, `AssetAndModelRegistry` | Independent of rendering engine (HyperFrames/Remotion). |
| **4. Reference Learning** | Reference analysis profiles, style comparison, feedback-driven preference records | `VideoUnderstanding`, `StyleIntelligence`, `AssetAndModelRegistry` | Never claims model weight retraining unless real training exists. |
| **5. Video Understanding** | Pipeline orchestration: probe -> audio -> transcript -> scenes -> summary | `ResourceManager`, `AIGateway`, `AssetAndModelRegistry`, `Optimiser` | Does not send raw binary video to expensive LLMs when FFmpeg/Whisper suffices. |
| **6. Automatic QA** | Deterministic media probes + subtitle/audio/frame checks -> `QualityReport` | `AssetAndModelRegistry`, `ResourceManager` | Cannot mark a job approved for final export on its own. |
| **7. Human Approval Workflow** | Plan approval, preview inspection, revision requests, final export gate | `JobStateManager`, `QualityAssurance`, `AssetAndModelRegistry` | Final export is blocked unless explicit human approval state is recorded. |
| **8. Portable Cloud Workers** | Standard `WorkerJob` / `WorkerResult` contract, `WorkerAdapter` interface, `SimulatedWorkerAdapter` (clearly labeled), Kaggle/Colab adapters | `AssetStoragePort` | Never stores credentials in payloads; never fakes real cloud execution. |
| **9. Asset & Model Registry** | Asset metadata, lineage, versions, model catalog, prompt catalog, `AssetStoragePort` | Persistence, Security (path validation) | Never stores large media blobs inside SQLite. |
| **10. Processing Optimiser** | Content-hash caching, stage skip decisions, CPU vs GPU task hints | `AssetAndModelRegistry`, `ResourceManager` | Never skips a stage if input hashes or parameters changed. |
| **11. Shared Documentation** | Documentation inventory, ADR links, sync checks | Filesystem (read-only verification) | — |

---

## 5. Data Contracts and Job Lifecycle

All contracts carry `schemaVersion: "1.0.0"`.

### 5.1 Job Lifecycle State Machine

```text
CREATED -> VALIDATING -> QUEUED -> RESOURCE_SELECTION -> WAITING_FOR_WORKER -> RUNNING
                                                                                  |
   +------------------------------------------------------------------------------+
   v
CHECKPOINTING ---> INTERRUPTED ---> RECOVERING ---> RESOURCE_SELECTION
   |
   +--> AWAITING_APPROVAL ---> COMPLETED
   |
   +--> FAILED / CANCELLED
```

Valid transitions are strictly enforced by `JobStateManager`:
- `CREATED` -> `VALIDATING` | `CANCELLED`
- `VALIDATING` -> `QUEUED` | `FAILED` | `CANCELLED`
- `QUEUED` -> `RESOURCE_SELECTION` | `WAITING_FOR_WORKER` | `CANCELLED`
- `RESOURCE_SELECTION` -> `WAITING_FOR_WORKER` | `RUNNING` | `QUEUED` | `FAILED` | `CANCELLED`
- `WAITING_FOR_WORKER` -> `RESOURCE_SELECTION` | `RUNNING` | `CANCELLED` | `FAILED`
- `RUNNING` -> `CHECKPOINTING` | `INTERRUPTED` | `AWAITING_APPROVAL` | `COMPLETED` | `FAILED` | `CANCELLED`
- `CHECKPOINTING` -> `RUNNING` | `INTERRUPTED` | `AWAITING_APPROVAL` | `COMPLETED` | `FAILED`
- `INTERRUPTED` -> `RECOVERING` | `QUEUED` | `CANCELLED` | `FAILED`
- `RECOVERING` -> `RESOURCE_SELECTION` | `QUEUED` | `FAILED` | `CANCELLED`
- `AWAITING_APPROVAL` -> `QUEUED` (revision requested) | `COMPLETED` (approved & exported) | `CANCELLED` | `FAILED`
- Terminal states: `COMPLETED`, `FAILED`, `CANCELLED`.

### 5.2 Core Contracts

- **`JobRecord`**: `id`, `schemaVersion`, `projectId`, `jobType`, `state`, `priority`, `idempotencyKey`, `requiredCapabilities`, `stages[]`, `latestCheckpointId`, `assignedProviderId`, `assignedWorkerId`, `error`, `createdAt`, `updatedAt`.
- **`JobStageRecord`**: `stageName`, `status` (`pending | running | completed | skipped | failed | interrupted`), `inputAssetIds[]`, `outputAssetIds[]`, `providerId`, `startedAt`, `completedAt`, `checkpointId`, `resourceUsage`, `error`.
- **`CheckpointRecord`**: `id`, `jobId`, `stageName`, `sequence`, `completedStages[]`, `intermediateAssetIds[]`, `cursorState` (JSON), `contentHash`, `createdAt`.
- **`WorkerJobContract`**: `jobId`, `jobType`, `idempotencyKey`, `inputAssets[]`, `requiredCapabilities`, `requiredSoftware[]` (`{ name, minVersion }`), `instructions`, `outputDestination`, `checkpoint`, `executionLimits` (`{ maxDurationSeconds, maxOutputBytes }`).
- **`WorkerResultContract`**: `jobId`, `workerId`, `providerId`, `status` (`completed | interrupted | failed`), `completedStages[]`, `producedAssets[]`, `checkpoint`, `logs[]`, `resourceUsage` (`{ wallSeconds, gpuSeconds, isEstimated }`), `error`.

---

## 6. Resource Manager Implementation Design

The `ResourceManager` coordinates the **WAKE–WORK–SLEEP** cycle through 10 explicit internal components:

1. **ProviderRegistry**: Holds registered `ProviderDescriptor` entries (`id`, `name`, `kind`, `costTier`, `executionMode`, `capabilities`, `knownLimits`, `isSimulated`).
2. **CapabilityMatcher**: Filters providers whose capabilities (e.g., `cpu`, `gpu_t4`, `ffmpeg`, `whisper`, `hyperframes`) satisfy `job.requiredCapabilities`.
3. **AvailabilityChecker**: Queries each provider adapter's `checkAvailability()`. Never fabricates availability; returns `status: 'available' | 'busy' | 'unavailable' | 'unknown'` with `evidenceSource` and `checkedAt`.
4. **QuotaMonitor**: Tracks `known` (API-reported), `estimated` (locally metered), and `unknown` quota units (e.g., Kaggle weekly GPU hours remaining, Gemini RPM/RPD).
5. **CostGuard**: Evaluates every candidate `(provider, operation)` before selection. Rejects `paid` and `unknown` cost tiers unless an explicit valid `SpendApprovalToken` is attached.
6. **JobScheduler**: Prioritizes jobs (`high > normal > low`, FIFO within priority), enforces WAKE (transitions idle -> active only when runnable work exists) and SLEEP (releases worker & returns idle count to 0 when queue drains).
7. **CheckpointManager**: Persists atomic `CheckpointRecord` snapshots after each completed stage. On recovery, computes remaining stages = `allStages - checkpoint.completedStages`, preventing duplicate work and duplicate asset creation via `idempotencyKey`.
8. **FallbackManager**: Ordered fallback across eligible **free-tier** providers only (never falls back to paid providers). If no free provider is available, returns `WAIT_IN_QUEUE` rather than failing or spending money.
9. **ResourceAnalytics**: Aggregates job durations, failure/interruption rates, estimated GPU seconds saved by caching/checkpointing, and provider utilization.
10. **JobStateManager**: Enforces valid transitions and writes durable `JobRecord` updates + audit trail inside SQLite transactions.

---

## 7. Cloud-Worker Strategy (WAKE–WORK–SLEEP)

| Provider Candidate | Cost Tier | Execution Mode | Verified Capabilities & Limits | Role in AI Lab |
| :--- | :--- | :--- | :--- | :--- |
| **Simulated Local Worker** (`simulated-local`) | `free` | `simulated` | In-process/local test double; zero GPU/network cost. **Explicitly labeled simulated.** | Phase 2–5 automated testing, interruption/recovery simulation, CI. |
| **Local Control Laptop** (`local-control`) | `free` | `local_lightweight` | Windows i5-6300U, 16 GB RAM, no NVIDIA GPU, no FFmpeg yet. | Lightweight config, validation, registry, short fixture checks only (never heavy rendering). |
| **Kaggle Notebooks** (`kaggle-batch`) | `free_tier_limited` | `unattended_batch` | ~30+ hrs/week rolling GPU quota (T4x2 / P100); official `kaggle kernels push` headless batch execution; shuts down on completion. Prohibits persistent web servers/tunnels. | **Primary free GPU worker** for Whisper transcription, scene/frame analysis, and FFmpeg/composition batch jobs in Phase 4/6. |
| **Google Colab** (`colab-interactive`) | `free_tier_limited` | `interactive_manual` | Dynamic unannounced GPU quota (T4 when available); ~90 min idle disconnect; **prohibits unattended background execution & anti-idle circumvention** on free tier. | **Manual/interactive fallback only** when user opens notebook in browser; never used for unattended automation. |
| **Control Plane Hosting (Phase 6)** | `free_tier_limited` | `control_plane_only` | **Cloudflare Workers** (100k req/day, 10ms CPU/req, no card), **Vercel Hobby** (personal use, no card), or **Render Free** (sleeps after 15m idle, no card; avoid Render's 30-day expiring DB). | Hosts lightweight web UI + job/approval API only; never runs FFmpeg/Whisper. |

---

## 8. Google Drive Storage Strategy

- **Directory Layout on Google Drive:**
  ```text
  AI-LAB/
    SYSTEM/
      configuration/
      documentation/
      logs/
      registries/          # Periodic metadata/DB snapshots for portability
      model-profiles/
      prompt-library/
    APPLICATIONS/
      VIDEO-EDITOR/
        PROJECTS/
        ORIGINALS/         # Immutable user uploads (never overwritten)
        AUDIO/
        TRANSCRIPTS/
        REFERENCES/
        STYLES/
        INTERMEDIATE/
        PREVIEWS/
        EXPORTS/
        REPORTS/
  ```
- **Authentication & Quotas:** OAuth 2.0 user-authorized flow (desktop/web PKCE, refresh token stored outside repo in OS credential store or encrypted secret). Respects Google Drive Standard Tier (~5,000 req/day baseline per project, 750 GB/day user upload cap), uses **resumable uploads** for all media files, and **truncated exponential backoff with jitter** on HTTP `429`/`403`.
- **Transfer Discipline:** Workers download only required inputs into temporary worker scratch (`/tmp/ai-lab/<jobId>`), upload resulting outputs/checkpoints back to Drive, and clean scratch on exit.
- **Asset Safety:** `AssetAndModelRegistry` enforces immutable versioned keys (`assetId + vN`); overwriting an `ORIGINAL` asset is rejected at the API/service boundary.

---

## 9. Cost and Quota Enforcement Strategy

1. **Cost Tier Enum:** `'free' | 'existing_subscription' | 'free_tier_limited' | 'paid' | 'unknown'`.
2. **Hard Rules Enforced in `CostGuard.assertAuthorized()`:**
   - `free`: Allowed.
   - `free_tier_limited`: Allowed **only** if `QuotaMonitor` confirms request does not exceed known/safe remaining threshold; otherwise queue/wait.
   - `existing_subscription`: Allowed **only** for the specific surface covered by the subscription (e.g., Google AI Plus applies to consumer chat, **NOT** Gemini Developer API billing).
   - `paid`: **Blocked** unless an explicit `SpendApprovalToken` (with user ID, max spend cap, scope, expiry) is supplied and `ALLOW_PAID_SERVICES=true` (default `false`).
   - `unknown`: **Blocked** under default zero-spend policy (`ALLOW_UNKNOWN_COST=false`). Never treated as free.
3. **Gemini API Free Tier Guardrails:**
   - Default Flash free tier: 15 RPM / 1M TPM / 1,500 RPD; Pro free tier: 2–5 RPM / 25–100 RPD (subject to Google AI Studio updates).
   - `UniversalAIGateway` applies local token-bucket rate limiting + response caching + prompt budget caps before calling any adapter, preventing `429` storms and silent paid upgrades.

---

## 10. Security Strategy

1. **Secrets Management:** `.env` gitignored; `.env.example` contains placeholder keys only. Logger (`SecretRedactor`) strips keys matching `API_KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `AUTHORIZATION`, `Bearer ...` before writing logs.
2. **Path Traversal Prevention:** `safeResolvePath(baseDir, untrustedPath)` normalizes, rejects null bytes, rejects absolute paths outside root, and verifies `resolved.startsWith(baseResolved + path.sep)` before any filesystem operation.
3. **Upload & Job Input Validation:** Strict allowlists for media MIME/extensions, max file size limits, URL validation (`yt-dlp` adapter strictly disabled unless explicitly enabled for permitted URLs, never bypassing auth/DRM/CAPTCHA).
4. **Worker Least Privilege:** Workers receive scoped job input/output references for a single `jobId` rather than blanket account credentials.
5. **External Response Validation:** Every AI Gateway response and `WorkerResultContract` is schema-validated before state mutation.
6. **Audit Trail:** All job state changes, cost-guard blocks/approvals, and human export approvals are recorded in an append-only `audit_logs` table.

---

## 11. Implementation Roadmap

- **Phase 0 (Done):** Environment & workspace audit.
- **Phase 1 (Done):** Technical blueprint, ADRs, and architecture specifications.
- **Phase 2 (Next — Implementing Now):** Core foundation in TypeScript/Node.js: config, structured logging, security guards, SQLite persistence, Asset & Model Registry, Cost Guard, Universal AI Gateway (with `MockAIProvider`), Portable Worker interface (`SimulatedWorkerAdapter`), Resource Manager (10 components), Job Lifecycle & Checkpoint recovery, Shared Documentation System, and full automated test suite.
- **Phase 3 — Video Intelligence:** Video Understanding Pipeline, Reference Learning System, Editing Style Intelligence, structured editing-plan generation (plus tutorial inspection once supplied).
- **Phase 4 — Video Processing:** HyperFrames (primary) composition integration, FFmpeg processing adapter, Whisper transcription integration, Kaggle batch worker scripts, Processing Optimiser, checkpoint-based recovery E2E.
- **Phase 5 — User Experience & Quality:** Web/API control plane, upload workflow, conversational editing parameter translator, Automatic Quality Assurance checks, Human Approval Workflow, preview & export gating.
- **Phase 6 — Cloud Deployment & Optimisation:** Google Drive OAuth & resumable storage adapter, Kaggle `kernels push` automation, free control-plane deployment (explicit user approval required), scale-to-zero & interruption E2E verification.

---

## 12. Risks, Limitations, and Unresolved Decisions

| Item | Type | Impact & Mitigation |
| :--- | :--- | :--- |
| **Reference tutorial video unavailable** | Unresolved Input | Cannot mirror exact tutorial pipeline until user supplies file/location. Mitigated by keeping `StyleIntelligence` and `CompositionEngine` behind clean interfaces. |
| **Node.js `ia32` (32-bit) installed locally** | Env Limitation | Fine for Phase 2–3, but will block `win32-x64` Chromium/Remotion/HyperFrames binaries in Phase 4. Mitigation: recommend upgrading Node.js to 64-bit (`win32-x64`). |
| **No local Python or FFmpeg** | Env Limitation | Phase 2 needs neither; Phase 3/4 local media fixture testing will require FFmpeg (`winget install Gyan.FFmpeg`) or remote execution. |
| **Google AI Plus vs. Gemini Developer API** | Platform Fact | Google AI Plus subscription does **not** grant free Gemini API quota; API calls use Google AI Studio Free Tier (strict RPM/RPD limits). |
| **Colab Free Tier prohibits unattended runs** | Provider Limit | Cannot use Colab for automated background jobs. Kaggle `kernels push` (~30h/wk GPU) is the primary unattended free batch candidate. |
| **Kaggle 30h/week rolling GPU cap** | Quota Risk | Long renders/transcriptions could exhaust weekly quota; `ProcessingOptimiser` caching + `WAIT_IN_QUEUE` fallback prevents waste. |
| **Remotion vs. HyperFrames licensing & tutorial match** | Unresolved Decision | HyperFrames is Apache 2.0; Remotion is free only for <=3 employees. Finalize if/when tutorial is inspected. |
