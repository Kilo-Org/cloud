import type {
  GatewayRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { normalizeToolCallIds } from '@kilocode/web-shared/lib/ai-gateway/tool-calling';
import { isRecord } from './json-schema-traversal';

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
  console.debug('[replaceMaxTokensWithMaxCompletionTokens] replaced deprecated max_tokens');
}

// OpenAI can implicitly enable strict validation for omitted flags. With large tool sets
// this can end a parallel-tool response before the model generates any output.
function defaultFunctionToolStrict(request: GatewayRequest) {
  let changed = 0;
  function defaultStrict(fn: unknown) {
    if (isRecord(fn) && fn.strict === undefined) {
      fn.strict = false;
      changed++;
    }
  }

  if (request.kind === 'responses' && Array.isArray(request.body.tools)) {
    for (const tool of request.body.tools) {
      if (tool?.type === 'function') defaultStrict(tool);
      if (tool?.type === 'namespace' && Array.isArray(tool.tools)) {
        for (const nested of tool.tools) {
          if (nested?.type === 'function') defaultStrict(nested);
        }
      }
    }
  } else if (request.kind === 'chat_completions' && Array.isArray(request.body.tools)) {
    for (const tool of request.body.tools) {
      if (tool?.type === 'function') defaultStrict(tool.function);
    }
  }

  if (changed > 0) {
    console.debug('[defaultFunctionToolStrict] defaulted function tools to non-strict', {
      requestKind: request.kind,
      changed,
    });
  }
}

export function applyOpenAiModelSettings(requestToMutate: GatewayRequest) {
  defaultFunctionToolStrict(requestToMutate);
  // OpenAI rejects tool call ids longer than 64 characters with string_above_max_length
  normalizeToolCallIds(
    requestToMutate,
    toolCallId =>
      typeof toolCallId === 'string' && toolCallId.length > OPENAI_MAX_TOOL_CALL_ID_LENGTH
  );
}
