# Project rules

- **Verify:** run `bash scripts/check.sh` (typecheck, tests, docs:verify). Nothing is "done" without its output.
- **Workflow:** follow `docs/skills/agentic-workflow-skill.md`. State lives in `tasks/RUN_STATE.json`, deferred work in `tasks/BACKLOG.md`.
- **No AI attribution:** no `Co-Authored-By`, session links or AI credit in commits, PRs, code or docs. Commit as the repository owner.
- **Fail closed:** validate input at the boundary. If it is unknown or unsupported, reject with a clear error; never guess or silently fall back.
- **Bounded cards:** one vertical slice at a time, touching only the card's allowed files.
- **2-strike circuit breaker:** the same issue failing twice sets the card to BLOCKED. Stop that card and report.
- **Git:** work on the assigned branch. Never push to `main`, never force-push.
- **Product guardrails:** zero spend, no paid services, and never approve an export without explicit human sign-off.
