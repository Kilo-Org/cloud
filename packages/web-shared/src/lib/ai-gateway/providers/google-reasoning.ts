import type { OpenRouterChatCompletionRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { ReasoningFormat } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/format';
import { ReasoningDetailType } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import { GEMINI_THOUGHT_TAG_MARKER } from '@kilocode/web-shared/lib/ai-gateway/reasoning-details-transform';

function setGeminiThoughtSignature(value: Record<string, unknown>, signature: string) {
  const extraContent = isRecord(value.extra_content) ? value.extra_content : {};
  const google = isRecord(extraContent.google) ? extraContent.google : {};
  value.extra_content = {
    ...extraContent,
    google: {
      ...google,
      thought_signature: signature,
    },
  };
}

function mapGeminiReasoningDetails(request: OpenRouterChatCompletionRequest) {
  for (const message of request.messages) {
    if (!isRecord(message)) {
      continue;
    }

    delete message.thoughtSignature;
    delete message.reasoning;

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.filter(isRecord) : [];
    const toolCallsById = new Map<string, Record<string, unknown>>();
    for (const toolCall of toolCalls) {
      const legacySignature = toolCall.thoughtSignature;
      delete toolCall.thoughtSignature;
      if (typeof legacySignature === 'string') {
        setGeminiThoughtSignature(toolCall, legacySignature);
      }
      // First write wins, so a duplicate id keeps the earliest tool call.
      if (typeof toolCall.id === 'string' && !toolCallsById.has(toolCall.id)) {
        toolCallsById.set(toolCall.id, toolCall);
      }
    }

    const reasoningDetails = message.reasoning_details;
    delete message.reasoning_details;
    if (!Array.isArray(reasoningDetails)) {
      continue;
    }

    for (const detail of reasoningDetails) {
      if (
        !isRecord(detail) ||
        detail.type !== ReasoningDetailType.Encrypted ||
        typeof detail.data !== 'string' ||
        detail.format !== ReasoningFormat.GoogleGeminiV1
      ) {
        continue;
      }

      const toolCall = typeof detail.id === 'string' ? toolCallsById.get(detail.id) : undefined;
      setGeminiThoughtSignature(toolCall ?? message, detail.data);
    }
  }
}

/**
 * Gemini 2.x sets thinking with a token budget and rejects `thinking_level`. These are the budgets
 * Google maps `reasoning_effort` to on its OpenAI-compatible endpoints.
 */
const GEMINI_2_THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 1024,
  medium: 8192,
  high: 24576,
  xhigh: 24576,
  max: 24576,
};

function isGemini2Model(model: string) {
  return /gemini-2(\.|-|$)/.test(model);
}

/** Gemini 2.0 and 2.x Flash-Lite think only when given a budget. */
function isGemini2ThinkingOffByDefault(model: string) {
  return /gemini-2\.0|gemini-2(\.\d+)?-flash-lite/.test(model);
}

/**
 * The thinking config for an effort, or null to leave thinking to the model. Gemini rejects
 * `include_thoughts` when the model does not think, so it is not asked for from a Gemini 2.x model
 * that does not think by default and gets no effort.
 */
function geminiThinkingConfig(model: string, effort: string | undefined) {
  if (effort === 'none') return null;
  if (!isGemini2Model(model)) {
    return { ...(effort !== undefined && { thinking_level: effort }), include_thoughts: true };
  }
  const budget = effort === undefined ? undefined : GEMINI_2_THINKING_BUDGETS[effort];
  if (budget !== undefined) return { thinking_budget: budget, include_thoughts: true };
  return isGemini2ThinkingOffByDefault(model) ? null : { include_thoughts: true };
}

export function applyGeminiReasoningRequestTransform(request: OpenRouterChatCompletionRequest) {
  // The effort comes as `reasoning_effort` or in OpenRouter's `reasoning` object, which Kilo
  // clients send and Gemini does not know.
  const reasoningEffort =
    request.reasoning_effort ??
    request.reasoning?.effort ??
    (request.reasoning?.enabled === false ? 'none' : undefined);
  const extra = request as typeof request & { google?: unknown };
  delete extra.reasoning_effort;
  delete extra.reasoning;

  const thinkingConfig = geminiThinkingConfig(request.model, reasoningEffort ?? undefined);
  if (thinkingConfig) {
    const existingGoogle = isRecord(extra.google) ? extra.google : {};
    extra.google = {
      ...existingGoogle,
      thinking_config: thinkingConfig,
      // Without streaming, thoughts and answer share one content string, and
      // only these tags separate them. Streams flag thought chunks instead, and
      // asking for tags there would also put the closing tag in the answer.
      ...(request.stream !== true ? { thought_tag_marker: GEMINI_THOUGHT_TAG_MARKER } : {}),
    };
  }

  mapGeminiReasoningDetails(request);
}
