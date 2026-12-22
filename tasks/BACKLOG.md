# Backlog

Found by reading the code on 2026-12-22; not yet reproduced.

## Problem 4: a pending job cannot be signed off after a CLI restart
`src/interactive-cli.ts` keeps `activeJobId` only in memory, so `signoff` answers
"No active job is available for sign-off" in a new session, although the job is still `AWAITING_APPROVAL`.

## Problem 5: large renders will probably fail
`src/systems/cloud-workers/simulated-worker.ts` returns the rendered file as `contentBase64`.
Node's maximum string length (about 512 MiB of characters) caps this at roughly 400 MB of video.

## CARD-003: BLOCKED after a third Checker rejection (not merged)
Unmerged work is in `tasks/blocked/CARD-003.patch` (apply with `git apply --3way`; after CARD-006, change `edit slow cuts` in its CLI test to a supported instruction). It passed 173/173 tests but was rejected.

- Fixed in the patch: false "Render rules applied" for an empty source and for an audio-only source.
- Open (reproduced by the Checker): the trim guard and fade-out timing use the file duration, not the video stream duration.
  With 2s of video and 10s of audio, "trim the first 5 seconds, resize" outputs no video, and "fade out" never fades.
  Trimming from 1.99s of a 2s clip produces a file with no streams. All still print "Render rules applied".
- Suggested: use the video stream duration, and fail the job if the output has no video frame.

On this branch, unrecognised instructions therefore still re-encode the video unchanged.

## Other parser gaps seen during CARD-003 review (not fixed)
- `reduce volume by 100%` or `to 0%` silently becomes 70% volume.
- Unsupported parts of a partly recognised instruction are ignored without a warning.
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
