# Job Recovery Procedures

## How Checkpoint Recovery Works
1. Each processing stage persists a SHA-256 integrity-hashed `CheckpointRecord` in SQLite via `CheckpointManager`.
2. If a worker is interrupted (e.g., Kaggle session timeout, preemption, or simulated crash), `ResourceManager` transitions the job to `INTERRUPTED` and releases the failed worker handle.
3. Calling `resourceManager.recoverJob(jobId)` transitions `INTERRUPTED -> RECOVERING -> RESOURCE_SELECTION`.
4. `CheckpointManager.computeRemainingStages()` filters out stages already recorded in the latest valid checkpoint so replacement workers execute **only remaining stages**.
5. Asset registration uses versioned paths and job `idempotencyKey` deduplication to prevent duplicate job records or overwriting original user assets.
