# Backlog

Found by reading the code on 2026-12-22; not yet reproduced.

## Problem 4: a pending job cannot be signed off after a CLI restart
`src/interactive-cli.ts` keeps `activeJobId` only in memory, so `signoff` answers
"No active job is available for sign-off" in a new session, although the job is still `AWAITING_APPROVAL`.

## Problem 5: large renders will probably fail
`src/systems/cloud-workers/simulated-worker.ts` returns the rendered file as `contentBase64`.
Node's maximum string length (about 512 MiB of characters) caps this at roughly 400 MB of video.
