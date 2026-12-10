import type { WorkerJobContract, WorkerResultContract } from '../cloud-workers/contracts.ts';

export interface OptimizationStrategy {
  partialRerender: boolean;
  useCache: boolean;
  preferredWorkerKind: 'cpu' | 'gpu';
}

export class ProcessingOptimizer {
  private cache: Map<string, WorkerResultContract> = new Map();

  optimize(job: WorkerJobContract): OptimizationStrategy {
    // Simple heuristic: if job has many stages, prefer GPU
    const preferredWorkerKind = job.stagesToRun.length > 3 ? 'gpu' : 'cpu';
    
    return {
      partialRerender: !!job.checkpoint,
      useCache: true,
      preferredWorkerKind,
    };
  }

  tryGetCachedResult(job: WorkerJobContract): WorkerResultContract | null {
    return this.cache.get(job.idempotencyKey) || null;
  }

  saveToCache(job: WorkerJobContract, result: WorkerResultContract): void {
    this.cache.set(job.idempotencyKey, result);
  }
}

