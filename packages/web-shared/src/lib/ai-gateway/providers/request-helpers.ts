/**
 * Helpers that rewrite a request body for a provider that speaks a stricter
 * format than the OpenRouter body shape, so any provider family can use them.
 */
import type {
  GatewayRequest,
  OpenRouterChatCompletionRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  getChatReasoningEffort,
  getReasoningEffort,
} from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-effort';

/** Report only the number removed, never client-supplied field values. */
export function removeUnsupportedFields<T extends object>(
  target: T,
  fields: readonly (keyof T)[],
  source: string
) {
  let removedFields = 0;
  for (const field of fields) {
    if (!Object.hasOwn(target, field)) continue;
    delete target[field];
    removedFields++;
  }
  if (removedFields > 0) {
    console.debug(`[${source}] removed unsupported request fields`, { removedFields });
  }
}

export function removeChatCompletionsMessageNames(request: OpenRouterChatCompletionRequest) {
  let removedNames = 0;
  for (const message of request.messages) {
    if ('name' in message) {
      delete message.name;
      removedNames++;
    }
  }
  if (removedNames > 0) {
    console.debug('[removeChatCompletionsMessageNames] removed message names', { removedNames });
  }
}

/** A configured effort overrides the client's effort, even when they use different spellings. */
export function applyConfiguredExtraBody(
  request: GatewayRequest,
  extraBody: Record<string, unknown>
) {
  Object.assign(request.body, extraBody);
  if (request.kind !== 'chat_completions') return;
  const { body } = request;
  if (body.reasoning?.effort == null || body.reasoning_effort == null) return;
  if (Object.hasOwn(extraBody, 'reasoning')) {
    body.reasoning_effort = body.reasoning.effort;
  } else if (typeof extraBody.reasoning_effort === 'string') {
    body.reasoning = { ...body.reasoning, effort: body.reasoning_effort };
  }
}

export function isReasoningExplicitlyDisabled(request: GatewayRequest) {
  if (request.kind === 'messages') {
    return request.body.thinking?.type === 'disabled';
  }
  if (request.kind === 'responses') {
    return getReasoningEffort(request) === 'none';
  }
  if (request.kind === 'generate_content') {
    return request.body.generationConfig?.thinkingConfig?.thinkingBudget === 0;
  }
  if (request.body.reasoning?.enabled === true) {
    return false;
  }
  if (request.body.reasoning?.enabled === false) {
    return true;
  }
  return (
    getChatReasoningEffort(request.body) === 'none' ||
    request.body.enable_thinking === false || // Alibaba
    request.body.thinking?.type === 'disabled' // Bytedance
  );
}

/**
 * Strict OpenAI-compatible upstreams reject OpenRouter's top-level `reasoning`
 * object as an unknown parameter, so its effort is carried over as the
 * standard `reasoning_effort` instead. `reasoning: { enabled: false }` maps to
 * `reasoning_effort: 'none'` only for upstreams that accept that value; others,
 * such as Chutes, reject it.
 */
export function replaceReasoningObjectWithReasoningEffort(
  request: GatewayRequest,
  { disableWithNoneEffort = false }: { disableWithNoneEffort?: boolean } = {}
) {
  if (request.kind !== 'chat_completions') {
    return;
  }
  const reasoningEffort =
    getChatReasoningEffort(request.body) ??
    (disableWithNoneEffort && request.body.reasoning?.enabled === false ? 'none' : undefined);
  if (reasoningEffort) {
    request.body.reasoning_effort = reasoningEffort;
  }
  removeUnsupportedFields(request.body, ['reasoning'], 'replaceReasoningObjectWithReasoningEffort');
}

/**
 * For Chat Completions upstreams that gate reasoning with a `thinking: { type }`
 * toggle and reject OpenRouter's top-level `reasoning` object: BytePlus, Z.ai,
 * and Kimi Code. The toggle mirrors an explicit client disable, and the
 * reasoning object is replaced because its `effort` has to reach those
 * upstreams as the standard `reasoning_effort` instead.
 */
export function applyThinkingToggleAndReasoningEffort(request: GatewayRequest) {
  if (request.kind !== 'chat_completions') {
    return;
  }
  request.body.thinking = {
    type: isReasoningExplicitlyDisabled(request) ? 'disabled' : 'enabled',
  };
  replaceReasoningObjectWithReasoningEffort(request);
}
