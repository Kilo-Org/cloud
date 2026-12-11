import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import type {
  GatewayRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { normalizeToolCallIds } from '@kilocode/web-shared/lib/ai-gateway/tool-calling';

const OPENAI_MAX_TOOL_CALL_ID_LENGTH = 64;

export {
  isGptOssModel,
  isOpenAiModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openai-model';

/**
 * OpenAI's own Chat Completions API, and Azure's, reject `max_tokens` for reasoning models and
 * accept `max_completion_tokens` for every model, so the deprecated field is renamed. Gateways that
 * Kilo pays for translate it themselves; this is for upstreams the gateway reaches directly.
 */
export function replaceMaxTokensWithMaxCompletionTokens(body: OpenRouterChatCompletionRequest) {
  if (body.max_tokens == null) return;
  body.max_completion_tokens ??= body.max_tokens;
  delete body.max_tokens;
  reportCompatHack('max-tokens-replaced-with-max-completion-tokens', { model: body.model });
}

export function applyOpenAiModelSettings(requestToMutate: GatewayRequest) {
  // OpenAI rejects tool call ids longer than 64 characters with string_above_max_length
  normalizeToolCallIds(
    requestToMutate,
    toolCallId =>
      typeof toolCallId === 'string' && toolCallId.length > OPENAI_MAX_TOOL_CALL_ID_LENGTH
  );
}
