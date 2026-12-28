import type {
  ByokPrivateBedrockEndpoint,
  ByokPrivateVertexEndpoint,
} from '@kilocode/db/schema-types';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { isGeminiModel } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { isGrokModel } from '@kilocode/web-shared/lib/ai-gateway/providers/xai';

/** The subset of a models.dev model the endpoint selectors need. */
export type EndpointModel = {
  id: string;
  provider?: { npm?: string; api?: string } | null;
};

const VERTEX_ANTHROPIC_SDK = '@ai-sdk/google-vertex/anthropic';
const VERTEX_MISTRAL_SDK = '@ai-sdk/mistral';
const VERTEX_OPENAI_COMPATIBLE_SDK = '@ai-sdk/openai-compatible';

/**
 * Gemini supports OpenAPI Chat Completions and native GenerateContent. Managed open and
 * partner models use Chat Completions, except Grok, which uses Responses so encrypted
 * reasoning round-trips. Claude uses Messages and Mistral its own Chat Completions,
 * both on `rawPredict` URLs. Returns null for publishers the gateway cannot call.
 */
export function selectVertexEndpoint(model: EndpointModel): ByokPrivateVertexEndpoint | null {
  const npm = model.provider?.npm;
  if (npm === VERTEX_ANTHROPIC_SDK) return 'raw-predict-messages';
  if (npm === VERTEX_MISTRAL_SDK) return 'raw-predict-chat';
  if (npm && npm !== VERTEX_OPENAI_COMPATIBLE_SDK) return null;
  const id = model.id.toLowerCase();
  if (isClaudeModel(id)) return 'raw-predict-messages';
  if (isGrokModel(id)) return 'openapi-responses';
  if (id.includes('mistral') || id.includes('codestral')) return 'raw-predict-chat';
  return isGeminiModel(id) ? 'openapi-chat-and-generate-content' : 'openapi-chat';
}

const BEDROCK_INFERENCE_PROFILE_PREFIX = /^(global|us|us-gov|eu|apac|au|jp|in|ca)\./;
const BEDROCK_GLOBAL_PROFILE_PREFIX = /^global\./;
const BEDROCK_MANTLE_SDK = '@ai-sdk/amazon-bedrock/mantle';
// Verified on 2026-10-26: open-weight models that mantle does not serve.
const BEDROCK_RUNTIME_ONLY_MODEL_PREFIXES = ['qwen.qwen3-next-', 'qwen.qwen3-vl-'];

export type BedrockEndpointModel = EndpointModel & {
  /** Whether the catalog also lists this model as a `global.` inference profile. */
  hasGlobalProfile?: boolean;
};

/**
 * The endpoint a Bedrock model should use. Claude needs a cross-region inference profile;
 * Grok returns encrypted reasoning through Responses (mantle or runtime); OpenAI GPT and
 * Gemma only work through mantle's Responses API; runtime-only open-weight models use runtime.
 */
export function selectBedrockEndpoint(model: BedrockEndpointModel): ByokPrivateBedrockEndpoint {
  const baseId = model.id.replace(BEDROCK_INFERENCE_PROFILE_PREFIX, '').toLowerCase();
  const hasGlobalProfile =
    model.hasGlobalProfile ?? BEDROCK_GLOBAL_PROFILE_PREFIX.test(model.id.toLowerCase());
  if (isClaudeModel(baseId)) return 'runtime-messages';
  if (isGrokModel(baseId)) return hasGlobalProfile ? 'runtime-responses' : 'mantle-responses';
  if (model.provider?.npm === BEDROCK_MANTLE_SDK && model.provider.api?.endsWith('/openai/v1')) {
    return 'mantle-responses';
  }
  if (hasGlobalProfile) return 'runtime-chat';
  if (BEDROCK_RUNTIME_ONLY_MODEL_PREFIXES.some(prefix => baseId.startsWith(prefix))) {
    return 'runtime-chat';
  }
  return 'mantle-chat';
}
