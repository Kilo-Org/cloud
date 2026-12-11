import type OpenAI from 'openai';
import type { GatewayProviderOptions } from '@ai-sdk/gateway';
import type { AnthropicProviderOptions } from '@ai-sdk/anthropic';
import type { ReasoningDetailUnion } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import type {
  AzureCredentials,
  BedrockCredentials,
  VertexCredentials,
} from '@kilocode/app-shared/byok-credentials';
import type Anthropic from '@anthropic-ai/sdk';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';

// Imports here must be type-only, and this file never imports the provider modules that import it
// (for example mistral.ts, openai.ts and reflection.ts), which is what keeps the cycle broken. Its
// own `reasoning-details` and `byok-credentials` imports are the permitted kind: types only.

export type OpenRouterProviderConfig = {
  order?: string[];
  sort?: 'price' | 'throughput' | 'latency';
  only?: string[];
  ignore?: string[];
  /**
   * `deny` excludes providers that store prompts for feedback or training. Providers may still
   * store prompts for compliance; `zdr` also excludes that.
   */
  data_collection?: 'allow' | 'deny';
  /**
   * `true` excludes providers that routinely store prompts, so it also excludes training. Providers
   * may still retain prompts for abuse prevention or legal obligations. Sent to Vercel as
   * `zeroDataRetention`.
   */
  zdr?: boolean;
  /**
   * Best-effort preference for providers that support every requested parameter. Support varies
   * by upstream; a provider may still serve the request without applying some parameters.
   */
  require_parameters?: boolean;
  /**
   * Best-effort preference for upstream provider fallback. Support varies by upstream, and
   * `false` does not prevent Kilo from retrying on another route.
   */
  allow_fallbacks?: boolean;
  max_price?: { prompt?: number; completion?: number; request?: number; image?: number };
};

export type VercelInferenceProviderConfig =
  | { apiKey: string; baseURL?: string }
  | AzureCredentials
  | BedrockCredentials
  | VertexCredentials;

export type VercelProviderConfig = {
  gateway?: GatewayProviderOptions & {
    byok?: Record<string, VercelInferenceProviderConfig[]>;
    // https://vercel.com/docs/ai-gateway/models-and-providers/session-affinity
    sessionId?: string;
    sessionAffinity?: boolean;
    // https://vercel.com/docs/ai-gateway/security-and-compliance/regional-inference
    inferenceRegion?: { scope: 'zone'; geoRegion: OrganizationDataRegion } | { scope: 'global' };
  };
  anthropic?: AnthropicProviderOptions;
};

/** True when prompts must not be used for training. Does not mean prompts are not retained. */
export function isDataCollectionExplicitlyDisallowed(
  provider: OpenRouterProviderConfig | undefined
) {
  return provider?.data_collection === 'deny' || provider?.zdr === true;
}

// https://openrouter.ai/docs/guides/features/plugins
export type OpenRouterPlugin = {
  id: string;
  enabled?: boolean;
  [option: string]: unknown;
};

export type OpenRouterReasoningConfig = {
  effort?: OpenAI.Chat.Completions.ChatCompletionReasoningEffort;
  max_tokens?: number;
  /**
   * Best-effort request to omit reasoning from Chat Completions responses, not to disable it.
   * Support varies by upstream, and some models return reasoning that clients must replay on
   * later turns.
   */
  exclude?: boolean;
  enabled?: boolean;
};

// OpenCode sometimes adds these non-standard properties
export type OpenCodeSpecificProperties = {
  description?: string;
  usage?: { include?: boolean };
  reasoningEffort?: string;
};

export type SharedGatewayRequestProperties = {
  // https://openrouter.ai/docs/features/provider-routing#requiring-providers-to-comply-with-data-policies
  provider?: OpenRouterProviderConfig;
  providerOptions?: VercelProviderConfig;

  // Fallback models. Not supported on any route: `removeModelsFallback` drops
  // `models` and `fallbacks` before a provider setting is built, so a fallback
  // can never be served unpaid.
  // https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request#request.body.models
  models?: string[];

  // Messages API fallback models we do not support: OpenRouter tries them when the requested
  // model fails, not only on Anthropic safety refusals
  // https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#server-side-fallback
  fallbacks?: unknown;

  // OpenRouter plugins (web search, PDF parsing with OCR, ...), stripped from free requests
  plugins?: OpenRouterPlugin[];

  // Non-standard reasoning configuration
  enable_thinking?: boolean; // Alibaba
  thinking?: { type?: 'enabled' | 'adaptive' | 'disabled' }; // ByteDance, Z.ai
};

export type GatewayResponsesRequest = SharedGatewayRequestProperties &
  OpenAI.Responses.ResponseCreateParams;

// https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
export type ThinkingBlockBinding = {
  prefix_mismatch_behavior?: 'error' | 'drop_block';
  /** Deprecated alias of `prefix_mismatch_behavior`; sending both is rejected. */
  mismatch_behavior?: 'error' | 'drop_block';
};

export type GatewayMessagesRequest = SharedGatewayRequestProperties &
  Anthropic.MessageCreateParams & {
    user?: string;
    session_id?: string;
    // Sampling parameters that clients still send but SDK 1.x dropped from `MessageCreateParams`.
    temperature?: number;
    top_p?: number;
    thinking?: Anthropic.ThinkingConfigParam & { block_binding?: ThinkingBlockBinding };
  };

/**
 * Approximately OpenRouter API request type. Actually based on OpenAI's, but the differences aren't huge.
 */
export type OpenRouterChatCompletionRequest = OpenAI.Chat.ChatCompletionCreateParams &
  SharedGatewayRequestProperties & {
    max_tokens?: number;
    transforms?: string[];

    // https://openrouter.ai/docs/use-cases/reasoning-tokens#controlling-reasoning-tokens
    reasoning?: OpenRouterReasoningConfig;

    /**
     * Legacy best-effort preference for returning reasoning. On OpenRouter, `false` is
     * equivalent to `reasoning.exclude: true`. Other routes may not honor either flag.
     */
    include_reasoning?: boolean;
  };

export type MessageWithReasoning = {
  reasoning?: string;
  reasoning_content?: string;
  reasoning_details?: ReasoningDetailUnion[];
};

// https://ai.google.dev/api/caching#Part
export type GeminiPart = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType?: string; data?: string };
  fileData?: { mimeType?: string; fileUri?: string };
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: {
    id?: string;
    name?: string;
    response?: Record<string, unknown>;
    /** Multimodal tool results, such as an image the tool returned. */
    parts?: GeminiPart[];
  };
  [key: string]: unknown;
};

// https://ai.google.dev/api/caching#Content
export type GeminiContent = { role?: string; parts?: GeminiPart[] };

// https://ai.google.dev/api/caching#Tool
export type GeminiTool = {
  functionDeclarations?: Array<{
    name: string;
    description?: string;
    parameters?: unknown;
    parametersJsonSchema?: unknown;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
};

// https://ai.google.dev/api/generate-content#ThinkingConfig
export type GeminiThinkingConfig = {
  includeThoughts?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: string;
};

// https://ai.google.dev/api/generate-content#generationconfig
export type GeminiGenerationConfig = {
  maxOutputTokens?: number;
  candidateCount?: number;
  responseLogprobs?: boolean;
  logprobs?: number;
  thinkingConfig?: GeminiThinkingConfig;
  [key: string]: unknown;
};

/**
 * Gemini's `generateContent` request body
 * (https://ai.google.dev/api/generate-content#request-body). The API names the model and the
 * streaming mode in the URL (`models/<model>:generateContent` or `:streamGenerateContent`); the
 * gateway carries them as `model` and `stream` like on its other APIs, and moves them back into the
 * URL when it sends the request upstream (`getChatApiPath`).
 */
export type GatewayGenerateContentRequest = SharedGatewayRequestProperties & {
  model: string;
  stream?: boolean;
  contents?: GeminiContent[];
  systemInstruction?: GeminiContent;
  tools?: GeminiTool[];
  toolConfig?: unknown;
  safetySettings?: unknown[];
  generationConfig?: GeminiGenerationConfig;
  cachedContent?: string;
  labels?: Record<string, string>;
};

export type GatewayRequest =
  | { kind: 'chat_completions'; body: OpenRouterChatCompletionRequest }
  | { kind: 'responses'; body: GatewayResponsesRequest }
  | { kind: 'messages'; body: GatewayMessagesRequest }
  | { kind: 'generate_content'; body: GatewayGenerateContentRequest };

export type OpenRouterGeneration = {
  data: {
    id: string;
    is_byok?: boolean | null;
    total_cost: number;
    upstream_inference_cost?: number | null;
    created_at: string;
    model: string;
    origin: string;
    usage: number;
    upstream_id?: string | null;
    cache_discount?: number | null;
    app_id?: number | null;
    streamed?: boolean | null;
    cancelled?: boolean | null;
    provider_name?: string | null;
    latency?: number | null;
    moderation_latency?: number | null;
    generation_time?: number | null;
    finish_reason?: string | null;
    native_finish_reason?: string | null;
    tokens_prompt?: number | null;
    tokens_completion?: number | null;
    native_tokens_prompt?: number | null;
    native_tokens_completion?: number | null;
    native_tokens_reasoning?: number | null;
    native_tokens_cached?: number | null; //missing from docs
    native_tokens_cache_creation?: number | null; //vercel specific
    num_media_prompt?: number | null;
    num_media_completion?: number | null;
    num_search_results?: number | null;
  };
};
