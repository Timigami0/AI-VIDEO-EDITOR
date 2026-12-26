# Project Progress

## Current Phase
Phase 5: System 11 — Application Interface & Conversational Editing

## Completed Systems
- Systems 1–9: implemented.
- System 10: approval workflow implemented; typecheck, tests, and docs verification remain unverified from earlier work.

## Guardrails
- Keep the 11-system modular monolith architecture.
- Preserve Resource Manager wake–work–sleep execution and scale-to-zero behavior.
- No paid services, added spend, or public deployment; route AI work through the existing Universal AI Gateway and CostGuard.
- Never auto-approve exports; require explicit human sign-off through System 10.

## System 11 Implementation in This Session
- Added typed application-interface contracts, service, and barrel exports under `src/systems/app-interface/`.
- Added a Node built-in `node:readline/promises` interactive CLI and wired the `src/index.ts` direct-run entry point to launch it. Importing the composition root still does not prompt; platform initialization remains the same and starts with Resource Manager in `SLEEP`.
- Natural-language instructions pass through Editing Style Intelligence with `useAIGateway: true` and persist a new version only through its existing gateway/cost-guard path; gateway errors propagate rather than falling back around policy.
- Added review snapshots joining preview assets, QA reports, and approval state; approval initiation, transitions, and explicit sign-off delegate to System 10.
- Added editing-job submission and targeted Resource Manager dispatch with `requireHumanApprovalOnSuccess: true` and no spend token. The dispatch targets the submitted job rather than waking unrelated queued work; existing Resource Manager and CostGuard policies remain authoritative.
- Explicit export sign-off validates that the linked job is awaiting approval and belongs to the stated project approval, then completes it only after System 10 returns a successful, QA-gated result.
- Wired the app interface, approval workflow, and QA service into the platform composition root.
- Added unit coverage for gateway routing and denial, empty commands, review data, approval integration, QA denial propagation (including ensuring no job completion on denial), and dispatching the submitted job by ID with approval-required/no-token settings.
- Added an offline integration test using the real platform composition root, simulated worker and AI provider, QA service, approval workflow, and CostGuard. It exercises the complete edit-to-explicit-sign-off path without paid providers.

## Files Created or Modified
- Created `src/systems/app-interface/contracts.ts`.
- Created `src/systems/app-interface/app-interface-service.ts`.
- Created `src/systems/app-interface/index.ts`.
- Created `tests/unit/app-interface.test.ts`.
- Modified `src/index.ts` to construct and expose System 11, Approval Workflow, and QA services; guarded direct execution now launches the interactive CLI while imports continue to initialize no prompt.
- Modified `src/systems/resource-manager/resource-manager.ts` to dispatch an identified queued job without dispatching a different job.
- Modified `tests/unit/app-interface.test.ts` with a real-system integration scenario.
- Created `src/interactive-cli.ts` for the built-in interactive prompt loop.
- Created `tests/unit/interactive-cli.test.ts` for import-safe CLI loop and exit behavior.
- Modified `src/index.ts` to launch the CLI only when executed directly.

## Startup Wiring Review (This Session)
- Read `PROGRESS.md`, `src/index.ts`, System 11's barrel/service/contracts, `src/interactive-cli.ts` and its unit test, `package.json`, and the approval/QA barrels.
- Confirmed `npm start` runs `node src/index.ts`; `src/index.ts` constructs the existing platform and starts the interactive CLI only when executed directly, so imports do not prompt.
- Confirmed the CLI uses `node:readline/promises` and supports project selection/local video loading, natural-language editing through System 11, preview/QA/approval inspection, explicit human transitions/sign-off, and shutdown on `exit`/`quit`.
- No source edits were needed: the requested startup wiring is already present.

## Files Created or Modified This Session
- No files created or modified. Reviewed existing wiring in `src/index.ts` and CLI behavior in `src/interactive-cli.ts`.

## Verification Status
- `npm run typecheck`: Not run; only file read/write/edit tools are permitted.
- `npm test`: Not run; only file read/write/edit tools are permitted.
- `npm run docs:verify`: Not run; only file read/write/edit tools are permitted.

## Remaining Blockers
- Verification requires command execution, outside the permitted tool set. No verification result is claimed.

## Local FFmpeg Rendering Work (This Session)
- Added opt-in FFmpeg execution to `SimulatedWorkerAdapter` for its `render_preview` stage when an actual non-empty local source asset exists. CLI enables this mode; other tests/callers retain simulation behavior by default.
- FFmpeg receives argument arrays (no shell), writes an MP4 under `outputs/`, and supports a bounded `trim` duration, `fade-in`, or clean H.264/AAC re-encode defaults.
- Worker-produced preview assets are registered by Resource Manager, associated with their render stage, and selected by the CLI as the System 9 QA target. Rendering errors fail the job rather than silently falling back to fake output.
- Resource Manager wake/work/sleep, no-token dispatch, and human approval flow remain unchanged.

## Files Created or Modified This Session
- Modified `src/systems/cloud-workers/simulated-worker.ts` for opt-in local rendering.
- Modified `src/index.ts` to pass configured asset storage root to the worker.
- Modified `src/interactive-cli.ts` to enable local rendering and run QA against the registered preview asset.
- Modified `src/systems/resource-manager/resource-manager.ts` to associate produced asset IDs with their stages.
- Modified `PROGRESS.md`.

## Local FFmpeg System 9 QA Work (This Session)
- Added `LocalFFmpegQAAdapter`, using `ffprobe` for actual stream/format/resolution/duration/frame-rate metadata and `ffmpeg` filters for black-frame detection, audio level/silence analysis, and a decode-error pass.
- The adapter resolves registered asset references under the configured asset root, reports missing/unreadable media as failed probe results, and does not substitute simulated metrics when local analysis fails.
- The CLI switches to local analysis with the local render worker, while tests and non-CLI callers retain `SimulatedQAAdapter` unless they explicitly select local analysis.
- Reports include warnings for checks that these commands do not measure (subtitle detail when subtitles exist; color-space and synchronization analysis; dropped-frame counts), rather than presenting those measurements as passes.
- Added focused adapter coverage using a mocked media-tool runner to exercise parsed ffprobe/ffmpeg data and persisted report identity.

## Files Created or Modified This Session
- Created `src/systems/quality-assurance/local-ffmpeg-qa-adapter.ts`.
- Modified `src/systems/quality-assurance/quality-assurance-service.ts`, `contracts.ts`, and `index.ts` to wire the local analyzer and expose measurement limitations.
- Modified `tests/unit/quality-assurance.test.ts` with local analyzer coverage.
- Also modified `src/systems/cloud-workers/simulated-worker.ts`, `src/systems/resource-manager/resource-manager.ts`, `src/interactive-cli.ts`, `src/index.ts`, and this file for the local render/preview flow described above.

## Verification Status
- `npm run typecheck`: Not run; the active tool restriction permits only relative-path file read/write/edit operations.
- `npm test`: Not run for the same restriction.
- `npm run docs:verify`: Not run for the same restriction.
- End-to-end local FFmpeg render/QA/sign-off: Not run. No result is claimed.

## Remaining Blockers
- Verification commands and an end-to-end CLI run need command execution, which is outside the permitted tools for this session. The local paths also require `ffmpeg` and `ffprobe` on PATH and a valid input video.
- The local QA adapter gives substantive media-derived checks but explicitly warns that subtitle timing/readability/positioning (when a subtitle stream exists), dropped frames, color space, and audio/video sync are not measured by this implementation.

## Audio Clipping Threshold Correction (This Session)
- In System 9, zero clipped samples with a peak at or below -0.1 dB now passes the Audio Clipping Check; all other inputs still use the configured -0.5 dB peak threshold and clipping-percentage rules.
- Added unit coverage for the reported -0.3 dB case and the inclusive -0.1 dB boundary.

## Files Modified This Session
- Modified `src/systems/quality-assurance/quality-assurance-service.ts`.
- Modified `tests/unit/quality-assurance.test.ts`.
- Modified `PROGRESS.md`.

## Verification Status
- `npm run typecheck`: Not run; only relative-path file read/write/edit tools are permitted.
- `npm test`: Not run for the same tool restriction.
- `npm run docs:verify`: Not run for the same tool restriction.

## Remaining Blockers
- Verification commands cannot be executed using the currently permitted tools. No test or typecheck result is claimed.

## Follow-up Typecheck and Test Fixes (This Session)
- Changed the simulated worker's optional asset-root field to an explicit `string | undefined` so it can be assigned under `exactOptionalPropertyTypes`.
- Updated the local QA frame-rate ratio parser to safely handle missing, malformed, or zero-denominator fields with `noUncheckedIndexedAccess`.
- Updated both warning-level audio fixtures to use `0.01%` clipped samples, which still exercises warning behavior without changing the zero-clipping `-0.3 dB` / `-0.1 dB` pass contract.
- Files modified: `src/systems/cloud-workers/simulated-worker.ts`, `src/systems/quality-assurance/local-ffmpeg-qa-adapter.ts`, `tests/unit/quality-assurance.test.ts`, and `PROGRESS.md`.

## Verification Status
- `npm run typecheck`: Pending; not run because command execution is unavailable under the file-only tool restriction.
- `npm test`: Pending; not run for the same reason.
- `npm run docs:verify`: Pending; not run for the same reason.

## Explicit QA-Warning Sign-off (This Session)
- The CLI tracks the exact latest QA report the user inspected with `qa`; it only requests warning allowance at explicit `signoff` when that same report has zero errors and at least one warning.
- Added a one-transition `allowQAWarnings` override through System 11 and System 10. It bypasses only warning blocking for that explicit action; any QA error still blocks, and the normal block policy remains the default everywhere else.
- Final transition history records `warningsReviewed: true` and a comment that the human reviewed QA warnings.
- Updated approval workflow and end-to-end app-interface tests for warning-review sign-off and error blocking.
- Files modified: `src/interactive-cli.ts`, `src/systems/approval-workflow/contracts.ts`, `src/systems/approval-workflow/approval-workflow-service.ts`, `src/systems/app-interface/contracts.ts`, `src/systems/app-interface/app-interface-service.ts`, `tests/unit/approval-workflow.test.ts`, `tests/unit/app-interface.test.ts`, and `PROGRESS.md`.

## Verification Status
- `npm run typecheck`: Pending; not run because only relative-path file read/write/edit tools are permitted.
- `npm test`: Pending for the same tool restriction.
- `npm run docs:verify`: Pending for the same tool restriction.

## Interactive QA Warning Sign-off (This Session)
- Added explicit `allowQAWarnings` handling to System 10 finalization. Default sign-off still blocks warnings; the override permits warning-only reports but explicitly blocks any report with one or more errors.
- The CLI only sends the override after `qa` displays the exact latest report and only when its summary has zero errors and at least one warning. Project changes, source loading, and new edits invalidate that review marker.
- The final approval transition records that warnings were reviewed. Added CLI coverage for requiring the current QA review, approval coverage for warning-only override and error blocking, and updated the real-system integration flow to sign off on warnings.
- Files modified: `src/interactive-cli.ts`, `src/systems/approval-workflow/contracts.ts`, `src/systems/approval-workflow/approval-workflow-service.ts`, `src/systems/app-interface/contracts.ts`, `src/systems/app-interface/app-interface-service.ts`, `tests/unit/interactive-cli.test.ts`, `tests/unit/approval-workflow.test.ts`, `tests/unit/app-interface.test.ts`, and `PROGRESS.md`.

## Verification Status
- `npm run typecheck`: Pending; not run because only relative-path file read/write/edit tools are permitted.
- `npm test`: Pending for the same tool restriction.
- `npm run docs:verify`: Pending for the same tool restriction.

## Multi-Rule FFmpeg Instruction Parsing (This Session)
- Extracted the local render instruction mapping out of the simulated worker into a pure, testable module, `src/systems/cloud-workers/ffmpeg-instruction-parser.ts`.
- The parser now supports chaining multiple rules in one `edit` instruction:
  - Trim/cut: "trim the first X seconds" (`-ss X`), "cut from HH:MM:SS to HH:MM:SS" and "from X to Y" (`-ss` plus a `-t` output duration), and "trim to N seconds" (duration only).
  - Resize/scale: "resize to WxH" / "scale to WxH" produce `scale=W:H`.
  - Speed: "speed up by Xx" produces `setpts=PTS/X` with `atempo=X`; "slow down by Xx" produces `setpts=PTS*X` with `atempo=1/X`. `atempo` factors outside 0.5–2.0 are split into a chain of filters.
  - Fades: "fade-in" and "fade-out" produce `fade=t=in` / `fade=t=out` filters; the fade-out start time is derived from the probed source duration and the requested trim and speed.
  - Volume: "reduce volume", "lower volume", "louder", percentage adjustments, and dB adjustments produce a single `volume=` filter (`volume=0.7`, `volume=-3dB`, ...).
- Every matched video rule is merged into one `-vf` chain and every matched audio rule into one `-af` chain, so multi-rule prompts execute together in a single FFmpeg pass.
- The local worker now probes the source with `ffprobe` (duration and audio-stream presence) before rendering. Audio filters are only applied when the source actually has an audio stream, and fade-out is only applied when a duration could be probed. Rendering failures still fail the job instead of falling back to a fake output.
- Added unit coverage for every rule, for the combined multi-rule chain (one `-vf`, one `-af`), for the no-audio case, and for the clean-re-encode fallback.

## Files Created or Modified This Session
- Created `src/systems/cloud-workers/ffmpeg-instruction-parser.ts`.
- Created `tests/unit/ffmpeg-instruction-parser.test.ts`.
- Modified `src/systems/cloud-workers/simulated-worker.ts` to use the shared parser and `ffprobe`-based media probing.
- Modified `src/systems/cloud-workers/index.ts` to export the parser helpers.
- Modified `PROGRESS.md`.

## Verification Status
- `npm run typecheck`: Pending; not run because only relative-path file read/write/edit tools are permitted in this session.
- `npm test`: Pending for the same tool restriction.
- `npm run docs:verify`: Pending for the same tool restriction. The verifier only checks that the required documentation files exist, and none were removed or renamed in this session.
- End-to-end local FFmpeg render with a real video file: Not run. It requires `ffmpeg` and `ffprobe` on PATH plus a real input asset.

## Remaining Blockers
- Verification commands cannot be executed with the currently permitted tools, so no test, typecheck, or documentation result is claimed.
- The local renderer needs `ffmpeg` and `ffprobe` on PATH for real rendering, duration probing, and the fade-out start time.

## Exact Next Step
When command execution is permitted, run `npm run typecheck`, `npm test`, and `npm run docs:verify`; resolve any failures and update this file with observed outcomes.

## FFmpeg Parser Follow-up (This Session)
- Confirmed the local FFmpeg instruction parser already supported multi-rule parsing for trim/cut, scale, speed, fades, volume, and combines matched video/audio filters into one `-vf`/`-af` chain.
- Updated the "louder" form to honor optional percentage or dB adjustments (for example, "louder by 25%" and "louder to 150%") instead of always applying the default boost.
- Added unit coverage for louder percentage-by, percentage-to, and dB adjustments.
- Files modified: `src/systems/cloud-workers/ffmpeg-instruction-parser.ts`, `tests/unit/ffmpeg-instruction-parser.test.ts`, and `PROGRESS.md`.
- `npm run typecheck`, `npm test`, and `npm run docs:verify`: Not run because the request permits only relative-path read/write/edit tools, which cannot execute commands.

## Fade Instruction Parsing Fix (This Session)
- Fixed fade-in and fade-out patterns to allow bare phrases such as "fade in" and "fade out" to use the default one-second duration; explicit duration phrases remain supported.
- Added no test changes because the existing parser tests already cover bare fade phrases individually and in a combined filter chain.
- Modified `src/systems/cloud-workers/ffmpeg-instruction-parser.ts` and `PROGRESS.md`.
- `npm test` was not run because command execution is outside the permitted file-tool set.
## CARD-001: Verified Baseline (2026-12-22)
- Environment: Linux cloud container, Node.js 22.24.0, npm 10.9.9, FFmpeg/FFprobe 6.1.1; dependencies installed with `npm ci`.
- Before any code change, `npm run typecheck`, `npm test` (134 passed, 0 failed) and `npm run docs:verify` (15/15) all passed. This supersedes the "not run" notes above.
- Added `tests/integration/e2e-ffmpeg.test.ts`: real FFmpeg render of a generated clip through load, edit, QA, approval and sign-off. `npm test` now requires `ffmpeg` and `ffprobe` on PATH.
- Run all checks with `bash scripts/check.sh`.

## CARD-002: Edit the Most Recently Loaded Video (2026-12-22, ACCEPTED, `fb3d32a`)
- `edit` sends only the newest `original_video` of the active project; before, the first loaded video was edited.
- Checker PASS; mutation check went red and back to green. `scripts/check.sh`: 136 passed, 0 failed.

## CARD-003: Reject Unrecognised Edit Instructions (2026-12-23, ACCEPTED, `c9532b5`, merged in PR #2 as `36e0d44`)
- An unrecognised instruction is now rejected; a recognised one prints the render rules applied.
- Render timing follows the video stream. Trims stay exact when a track starts late, and late audio keeps its place under speed changes.
- A render with no video frame, or a volume rule with no real audio to act on, fails and leaves no file.
- A percentage or dB value without "by" (`reduce volume 50%`) now means "by" for reduce and lower. It used to be ignored.
- Eight earlier and intermediate Checker rejections, then PASS. Mutation checks (audio padding, output limit, priming skip) went red and back to green. `scripts/check.sh`: 217 passed, 0 failed.

## CARD-004: Final Export Only After Sign-off (2026-12-22, ACCEPTED, `758d3d8`)
- Explicit sign-off writes a `final_export` copy of the job's own preview, verified by hash. A job with no rendered preview is refused.
- Exports are under `<asset root>/APPLICATIONS/VIDEO-EDITOR/EXPORTS/<project>/`; the CLI does not print the path.
- Checker PASS; mutation checks went red and back to green. `scripts/check.sh`: 146 passed, 0 failed.

## CARD-005: Approvals Bound to One Job (2026-12-22, ACCEPTED, `bdea6e9`)
- A new job can no longer inherit another job's approval. Existing databases gain a `job_id` column; old approvals cannot sign off.
- Checker PASS; mutation checks went red and back to green. `scripts/check.sh`: 152 passed, 0 failed.

## CARD-006: Sign-off QA Scoped to the Job (2026-12-22, ACCEPTED, `a263be3`)
- Sign-off counts only QA reports on the job's own `preview_video`; with none it is refused unless the QA policy is `ignore`.
- The CLI's `qa`, `signoff` and post-edit QA use the active job only. With no active job, `qa` still shows the project's latest report.
- Checker PASS; mutation checks went red and back to green. `scripts/check.sh`: 160 passed, 0 failed.

## Demo Recording and Product Check (2026-12-24)
- Ran the CLI end to end on a generated clip: early sign-off, a second edit during review and an unknown instruction were refused. The export matched the preview byte for byte, at 6.0s and 3 dB quieter.
- Added `docs/media/demo.gif` (30s) to the README and corrected the Node version there.
- Not tested: real camera footage, Windows.

## Status: PAUSED
All cards, CARD-001 to CARD-006, are merged into `main`. Open items are in `tasks/BACKLOG.md`.
