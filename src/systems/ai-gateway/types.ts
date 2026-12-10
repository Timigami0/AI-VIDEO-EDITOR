import type { CostClassification } from '../../core/types/common.ts';

export interface AIGenerateRequest {
  modelName: string;
  prompt: string;
  expectJson: boolean;
  timeoutMs: number;
  metadata?: Record<string, unknown>;
}

export interface AIProviderResponse {
  rawText: string;
  inputTokens: number;
  outputTokens: number;
  providerLatencyMs: number;
}

export interface AIProviderAdapter {
  readonly providerId: string;
  readonly costTier: CostClassification;
  readonly isSimulated: boolean;
  readonly supportedCapabilities: ReadonlyArray<string>;
  readonly defaultModel: string;
  generate(request: AIGenerateRequest): Promise<AIProviderResponse>;
}

export interface GatewayInvokeRequest<TOutput> {
  preferredProviderId?: string;
  requiredCapability?: string;
  modelName?: string;
  promptName: string;
  promptVersion: string;
  variables: Record<string, string>;
  expectJson?: boolean;
  validateOutput?: (parsed: unknown) => TOutput;
  useCache?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface GatewayInvokeResult<TOutput> {
  providerId: string;
  modelName: string;
  isSimulated: boolean;
  cached: boolean;
  output: TOutput;
  inputTokens: number;
  outputTokens: number;
}
