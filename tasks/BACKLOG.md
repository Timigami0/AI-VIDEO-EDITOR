# Backlog

Found by reading the code on 2026-12-22; not yet reproduced.

## Problem 4: a pending job cannot be signed off after a CLI restart
`src/interactive-cli.ts` keeps `activeJobId` only in memory, so `signoff` answers
"No active job is available for sign-off" in a new session, although the job is still `AWAITING_APPROVAL`.

## Problem 5: large renders will probably fail
`src/systems/cloud-workers/simulated-worker.ts` returns the rendered file as `contentBase64`.
Node's maximum string length (about 512 MiB of characters) caps this at roughly 400 MB of video.

## CARD-003: BLOCKED again after the resumed pass (two more Checker rejections, not merged)
Unmerged work is in `tasks/blocked/CARD-003.patch` (apply with `git apply`). It passed 197/197 tests but was rejected.

- Fixed in the patch: false "Render rules applied" for empty and audio-only sources; trim and fade timing now use the
  video stream's duration; a render with no video frame fails and leaves no file; trim + speed + fade-out timing.
- Open (reproduced by the Checker, a regression against this branch): the patch moves `-t` before `-i`. FFmpeg then counts
  it per stream, so a trim overruns when the audio or video track starts late. With audio starting at 2s,
  "trim to 5 seconds" gives about 7s; with video starting at 3s, "trim to 5 seconds, fade out" gives 8s, the last 3s black.
- Suggested by the Checker (tried with plain FFmpeg only): keep the input `-t` and add an output `-t` of keep / speed.
  Add trim tests for late-starting audio and late-starting video.

On this branch, unrecognised instructions therefore still re-encode the video unchanged.

## Other parser gaps seen during CARD-003 review (not fixed)
- `reduce volume by 100%` or `to 0%` silently becomes 70% volume.
- Unsupported parts of a partly recognised instruction are ignored without a warning.
- A comma right after a colon-format end time (`to 00:00:03, ...`) silently drops the trim.
- If `ffprobe` fails, the source is treated as having no audio and unknown duration.
- Trim combined with speed and fade-out places the fade-out at the wrong time.

## From the CARD-004 review (not fixed)
- Fixed in CARD-005: approvals are now bound to one job.
- Fixed in CARD-006: sign-off reads only QA of the job's own preview.
- With no active job, the CLI `qa` command still shows the latest report of the whole project. The CLI cannot re-run QA.
- The CLI cannot retry after a failed export write (the approval is used up) and does not print the export path.
  Exports are under `<asset root>/APPLICATIONS/VIDEO-EDITOR/EXPORTS/<project>/`.
- A crash between writing the export file and recording it leaves a file that blocks a retry for that job.
- Concurrent sign-offs of one job could write two exports.
