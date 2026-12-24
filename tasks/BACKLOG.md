# Backlog

Found by reading the code on 2026-12-22; not yet reproduced.

## Problem 4: a pending job cannot be signed off after a CLI restart
`src/interactive-cli.ts` keeps `activeJobId` only in memory, so `signoff` answers
"No active job is available for sign-off" in a new session, although the job is still `AWAITING_APPROVAL`.

## Problem 5: large renders will probably fail
`src/systems/cloud-workers/simulated-worker.ts` returns the rendered file as `contentBase64`.
Node's maximum string length (about 512 MiB of characters) caps this at roughly 400 MB of video.

## CARD-003: merged (PR #2, `36e0d44`)
Known limits of the merged behaviour (accepted by the Checker):
- `increase volume 50%` and `make it louder 50%` (no "by") still apply the default 120%.
- `trim 00:00:01 to 00:00:03` is read as "keep 1s".
- Only one audio priming frame is skipped; encoders with about two could let a range ending just after the start pass.
- In mkv/webm with AAC or MP3, a cut starting inside the last audio frame is rejected.
- With several audio tracks, the latest start and end are used, not necessarily those of the track FFmpeg picks.
- With late-starting video, a start-offset cut plus a speed change can leave audio out of sync (as before this card).
- "keep Ns" prints the requested length even when the source is shorter.

## Other parser gaps seen during CARD-003 review (not fixed)
- `reduce volume by 100%` or `to 0%` silently becomes 70% volume.
- Unsupported parts of a partly recognised instruction are ignored without a warning.
- A comma right after a colon-format end time (`to 00:00:03, ...`) silently drops the trim.
- If `ffprobe` fails, the source is treated as having no audio and unknown duration.
- Fixed in CARD-003: trim combined with speed and fade-out timing.

## From the CARD-004 review (not fixed)
- Fixed in CARD-005: approvals are now bound to one job.
- Fixed in CARD-006: sign-off reads only QA of the job's own preview.
- With no active job, the CLI `qa` command still shows the latest report of the whole project. The CLI cannot re-run QA.
- The CLI cannot retry after a failed export write (the approval is used up) and does not print the export path.
  Exports are under `<asset root>/APPLICATIONS/VIDEO-EDITOR/EXPORTS/<project>/`.
- A crash between writing the export file and recording it leaves a file that blocks a retry for that job.
- Concurrent sign-offs of one job could write two exports.

## From the 2026-12-24 product run (not fixed)
- After sign-off, `approval` reports "completed" but still shows `approve_final_export: in_progress`.
- `edit` prints "Rules applied: none" (style rules) just above "Render rules applied: ...", which reads as a contradiction.
