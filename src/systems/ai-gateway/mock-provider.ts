import type { AIGenerateRequest, AIProviderAdapter, AIProviderResponse } from './types.ts';

export type MockResponder = (request: AIGenerateRequest) => string;

/**
 * Simulated AI provider for offline development and automated testing.
 * Explicitly marks `isSimulated = true` so callers and logs never mistake
 * simulated outputs for real cloud model inference.
 */
export class MockAIProvider implements AIProviderAdapter {
  readonly providerId = 'mock-ai-provider';
  readonly costTier = 'free' as const;
  readonly isSimulated = true;
  readonly supportedCapabilities = ['text_generation', 'structured_json', 'style_translation'];
  readonly defaultModel = 'mock-flash-1';

  private readonly responder: MockResponder;
  callCount = 0;

  constructor(responder?: MockResponder) {
    this.responder =
      responder ??
      ((req) => {
        if (req.expectJson) {
          return JSON.stringify({
            simulated: true,
            model: req.modelName,
            summary: `Simulated structured response for prompt (${req.prompt.length} chars)`,
          });
        }
        return `[SIMULATED:${req.modelName}] ${req.prompt.slice(0, 120)}`;
      });
  }

  async generate(request: AIGenerateRequest): Promise<AIProviderResponse> {
    this.callCount += 1;
    const rawText = this.responder(request);
    return {
      rawText,
      inputTokens: Math.ceil(request.prompt.length / 4),
      outputTokens: Math.ceil(rawText.length / 4),
      providerLatencyMs: 1,
    };
  }
}
