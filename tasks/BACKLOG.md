# Backlog

Found by reading the code on 2026-12-22; not yet reproduced.

## Problem 4: a pending job cannot be signed off after a CLI restart
`src/interactive-cli.ts` keeps `activeJobId` only in memory, so `signoff` answers
"No active job is available for sign-off" in a new session, although the job is still `AWAITING_APPROVAL`.

## Problem 5: large renders will probably fail
`src/systems/cloud-workers/simulated-worker.ts` returns the rendered file as `contentBase64`.
Node's maximum string length (about 512 MiB of characters) caps this at roughly 400 MB of video.

## CARD-003: BLOCKED after two Checker rejections (not merged)
Unmerged work is in `tasks/blocked/CARD-003.patch` (apply with `git apply`). It passed 153/153 tests but was rejected.

- Rejection 1 (fixed in the patch): an empty source skipped FFmpeg, yet the CLI printed "Render rules applied".
- Rejection 2 (open): an audio-only file with a video extension gets "Render rules applied" for resize and fade
  rules that never ran. `probeMedia` does not check for a video stream. Suggested fix: reject a source with no
  video stream (cover art does not count) and add a test.

On this branch, unrecognised instructions therefore still re-encode the video unchanged.

## Other parser gaps seen during CARD-003 review (not fixed)
- `reduce volume by 100%` or `to 0%` silently becomes 70% volume.
- Unsupported parts of a partly recognised instruction are ignored without a warning.
- If `ffprobe` fails, the source is treated as having no audio and unknown duration.
- Trim combined with speed and fade-out places the fade-out at the wrong time.

## From the CARD-004 review (not fixed)
- **High:** approvals and the QA gate are per project, not per job. A new job can inherit an abandoned job's approval;
  one left at `review_qa_report` would let `signoff` export a new preview without repeating the review steps.
- The CLI cannot retry after a failed export write (the approval is used up) and does not print the export path.
  Exports are under `<asset root>/APPLICATIONS/VIDEO-EDITOR/EXPORTS/<project>/`.
- A crash between writing the export file and recording it leaves a file that blocks a retry for that job.
- Concurrent sign-offs of one job could write two exports.
