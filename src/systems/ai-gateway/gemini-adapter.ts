import {
  ExternalValidationError,
  ProviderUnavailableError,
} from '../../core/errors/domain-error.ts';
import type { AIGenerateRequest, AIProviderAdapter, AIProviderResponse } from './types.ts';

/**
 * Google AI Studio (Gemini Free Tier) adapter.
 * Classified strictly as `free_tier_limited` — separate from Google AI Plus consumer subscription.
 * Requires a user-supplied `GEMINI_API_KEY`; refuses to fake responses when unconfigured.
 */
export class GeminiFreeTierAdapter implements AIProviderAdapter {
  readonly providerId = 'gemini-ai-studio-free';
  readonly costTier = 'free_tier_limited' as const;
  readonly isSimulated = false;
  readonly supportedCapabilities = [
    'text_generation',
    'structured_json',
    'style_translation',
    'video_reasoning',
  ];
  readonly defaultModel: string;

  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: { apiKey: string; defaultModel?: string; baseUrl?: string }) {
    this.apiKey = options.apiKey;
    this.defaultModel = options.defaultModel ?? 'gemini-2.5-flash';
    this.baseUrl = options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
  }

  async generate(request: AIGenerateRequest): Promise<AIProviderResponse> {
    if (!this.apiKey) {
      throw new ProviderUnavailableError(
        'Gemini Free Tier adapter requires GEMINI_API_KEY (not configured)',
        { providerId: this.providerId },
      );
    }

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);

    try {
      const url = `${this.baseUrl}/models/${encodeURIComponent(request.modelName)}:generateContent`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: request.prompt }] }],
          generationConfig: request.expectJson
            ? { responseMimeType: 'application/json' }
            : undefined,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new ProviderUnavailableError(
          `Gemini API returned HTTP ${response.status} (check free-tier RPM/RPD quota)`,
          { providerId: this.providerId, status: response.status },
        );
      }

      const data = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (typeof text !== 'string' || text.length === 0) {
        throw new ExternalValidationError('Gemini API returned empty or malformed candidate text', {
          providerId: this.providerId,
        });
      }

      return {
        rawText: text,
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
        providerLatencyMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
