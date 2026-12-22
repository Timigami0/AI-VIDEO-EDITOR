# Agentic workflow

## Inverted Trust Pyramid
Trust a claim by how it was checked, not by who made it.
1. **Highest:** deterministic commands (`bash scripts/check.sh`, mutation checks, `git status`).
2. **Then:** a fresh, read-only Checker that did not write the change.
3. **Lowest:** the Worker's own report. It is never enough to accept a card.

## Cards
A card is one bounded vertical slice: one objective, a list of allowed files, a size, an exact test command.
Changing a file outside the list is a rejection; re-scope the card first.

## Roles and verdicts
- **Worker** (fresh): implements one card, test first. Does not commit or push.
- **Checker** (fresh, read-only): reviews the diff against the card and returns exactly one of
  `PASS`, `FAIL` (with reasons) or `BLOCKED` (cannot verify, with what is missing).
- **Orchestrator:** runs the checks itself, accepts or rejects, commits and pushes.

## Mutation check (every logic fix)
1. Revert the key line of the fix.
2. The targeted test must go RED.
3. Restore byte-identical (compare `sha256sum`).
4. The test must go GREEN and `git status` must show only the card's own changes before commit, and be clean after it.

## Circuit breaker
Increment `reject_count` on a Checker FAIL or a red CI run for the same issue.
At 2, set the card to `BLOCKED` and stop working on it.

## Pause and resume (`tasks/RUN_STATE.json`)
- **`pause project`:** finish or abandon the current atomic step, start nothing new, record `status: "PAUSED"`,
  the active card, its `step`, and any uncommitted files in `notes`. Commit the state file.
- **`resume project`:** read the state file, confirm branch, `git status` and `scripts/check.sh`,
  set `status: "RUNNING"` and continue from `active_card` / `step`. Re-verify; do not trust earlier results.
- Update the file whenever a card changes state.

## Accept and ship
On `PASS` plus green checks: commit, push within the push cap, record the hash and verdict in the state file.
