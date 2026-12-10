import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ExternalValidationError,
  ProviderUnavailableError,
} from '../../core/errors/domain-error.ts';
import type { Logger } from '../../core/logging/logger.ts';
import { createId, nowIso } from '../../core/types/common.ts';
import type { CostGuard, SpendApprovalToken } from '../cost-guard/index.ts';
import type { AssetAndModelRegistry } from '../registry/index.ts';
import type {
  AIProviderAdapter,
  GatewayInvokeRequest,
  GatewayInvokeResult,
} from './types.ts';

function renderTemplate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) => {
    return variables[key] ?? '';
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ProviderUnavailableError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Provider-independent AI Gateway enforcing:
 * - CostGuard policy checks before every external invocation
 * - Prompt template versioning via AssetAndModelRegistry
 * - Structured output parsing & validation
 * - Retry and timeout handling
 * - Deterministic response caching
 * - SQLite usage tracking
 */
export class UniversalAIGateway {
  private readonly db: DatabaseSync;
  private readonly costGuard: CostGuard;
  private readonly registry: AssetAndModelRegistry;
  private readonly logger: Logger;
  private readonly providers = new Map<string, AIProviderAdapter>();
  private readonly cache = new Map<string, unknown>();

  constructor(deps: {
    db: DatabaseSync;
    costGuard: CostGuard;
    registry: AssetAndModelRegistry;
    logger: Logger;
  }) {
    this.db = deps.db;
    this.costGuard = deps.costGuard;
    this.registry = deps.registry;
    this.logger = deps.logger.child({ system: 'ai-gateway' });
  }

  registerProvider(adapter: AIProviderAdapter): void {
    this.providers.set(adapter.providerId, adapter);
    this.registry.registerModel({
      providerId: adapter.providerId,
      modelName: adapter.defaultModel,
      version: '1.0.0',
      capabilities: [...adapter.supportedCapabilities],
      costTier: adapter.costTier,
      metadata: { isSimulated: adapter.isSimulated },
    });
  }

  listProviders(): AIProviderAdapter[] {
    return [...this.providers.values()];
  }

  async invoke<TOutput = unknown>(
    request: GatewayInvokeRequest<TOutput>,
    approvalToken?: SpendApprovalToken,
  ): Promise<GatewayInvokeResult<TOutput>> {
    const adapter = this.selectProvider(
      request.preferredProviderId,
      request.requiredCapability,
    );
    const modelName = request.modelName ?? adapter.defaultModel;
    const expectJson = request.expectJson ?? false;
    const useCache = request.useCache ?? true;
    const timeoutMs = request.timeoutMs ?? 15_000;
    const maxRetries = request.maxRetries ?? 1;

    const templateRecord = this.registry.getPromptTemplate(
      request.promptName,
      request.promptVersion,
    );
    const renderedPrompt = renderTemplate(templateRecord.template, request.variables);

    const cacheKey = createHash('sha256')
      .update(
        JSON.stringify({
          providerId: adapter.providerId,
          modelName,
          promptName: request.promptName,
          promptVersion: request.promptVersion,
          renderedPrompt,
          expectJson,
        }),
      )
      .digest('hex');

    if (useCache && this.cache.has(cacheKey)) {
      const cachedOutput = this.cache.get(cacheKey) as TOutput;
      this.logUsage({
        providerId: adapter.providerId,
        modelName,
        promptName: request.promptName,
        promptVersion: request.promptVersion,
        cached: true,
        inputTokens: 0,
        outputTokens: 0,
        costTier: adapter.costTier,
      });
      return {
        providerId: adapter.providerId,
        modelName,
        isSimulated: adapter.isSimulated,
        cached: true,
        output: cachedOutput,
        inputTokens: 0,
        outputTokens: 0,
      };
    }

    this.costGuard.assertAuthorized({
      providerId: adapter.providerId,
      operation: `ai.generate:${request.promptName}@${request.promptVersion}`,
      costTier: adapter.costTier,
      surface: adapter.isSimulated ? 'simulated' : 'developer_api',
      ...(approvalToken ? { approvalToken } : {}),
    });

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const providerResp = await withTimeout(
          adapter.generate({
            modelName,
            prompt: renderedPrompt,
            expectJson,
            timeoutMs,
          }),
          timeoutMs,
          `${adapter.providerId}:${modelName}`,
        );

        let parsed: unknown = providerResp.rawText;
        if (expectJson) {
          try {
            parsed = JSON.parse(providerResp.rawText);
          } catch (err) {
            throw new ExternalValidationError(
              `AI provider "${adapter.providerId}" returned invalid JSON`,
              { cause: err instanceof Error ? err.message : String(err) },
            );
          }
        }

        const validatedOutput = request.validateOutput
          ? request.validateOutput(parsed)
          : (parsed as TOutput);

        if (useCache) {
          this.cache.set(cacheKey, validatedOutput);
        }

        this.logUsage({
          providerId: adapter.providerId,
          modelName,
          promptName: request.promptName,
          promptVersion: request.promptVersion,
          cached: false,
          inputTokens: providerResp.inputTokens,
          outputTokens: providerResp.outputTokens,
          costTier: adapter.costTier,
        });

        this.logger.info('AI Gateway invocation completed', {
          providerId: adapter.providerId,
          modelName,
          isSimulated: adapter.isSimulated,
          promptName: request.promptName,
          promptVersion: request.promptVersion,
          attempt,
        });

        return {
          providerId: adapter.providerId,
          modelName,
          isSimulated: adapter.isSimulated,
          cached: false,
          output: validatedOutput,
          inputTokens: providerResp.inputTokens,
          outputTokens: providerResp.outputTokens,
        };
      } catch (err) {
        lastError = err;
        // Do not retry schema/validation errors or cost policy errors
        if (err instanceof ExternalValidationError) {
          throw err;
        }
        if (attempt === maxRetries) {
          break;
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private selectProvider(
    preferredProviderId?: string,
    requiredCapability?: string,
  ): AIProviderAdapter {
    if (preferredProviderId) {
      const found = this.providers.get(preferredProviderId);
      if (!found) {
        throw new ProviderUnavailableError(`AI provider not registered: ${preferredProviderId}`);
      }
      if (requiredCapability && !found.supportedCapabilities.includes(requiredCapability)) {
        throw new ProviderUnavailableError(
          `AI provider "${preferredProviderId}" lacks capability "${requiredCapability}"`,
        );
      }
      return found;
    }

    const candidates = [...this.providers.values()].filter((p) =>
      requiredCapability ? p.supportedCapabilities.includes(requiredCapability) : true,
    );
    const eligible = candidates.find((p) =>
      this.costGuard.evaluate({
        providerId: p.providerId,
        operation: 'ai.select_provider',
        costTier: p.costTier,
        surface: p.isSimulated ? 'simulated' : 'developer_api',
      }).allowed,
    );

    if (!eligible) {
      throw new ProviderUnavailableError('No free/eligible AI provider available for request', {
        requiredCapability,
      });
    }
    return eligible;
  }

  private logUsage(entry: {
    providerId: string;
    modelName: string;
    promptName: string;
    promptVersion: string;
    cached: boolean;
    inputTokens: number;
    outputTokens: number;
    costTier: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO ai_usage_logs (
          id, provider_id, model_name, prompt_name, prompt_version,
          cached, input_tokens, output_tokens, cost_tier, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        createId('aiu'),
        entry.providerId,
        entry.modelName,
        entry.promptName,
        entry.promptVersion,
        entry.cached ? 1 : 0,
        entry.inputTokens,
        entry.outputTokens,
        entry.costTier,
        nowIso(),
      );
  }
}
