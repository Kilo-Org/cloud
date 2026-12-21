import type { OpenRouterChatCompletionRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { ReasoningFormat } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/format';
import { ReasoningDetailType } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';
import { GEMINI_THOUGHT_TAG_MARKER } from '@kilocode/web-shared/lib/ai-gateway/reasoning-details-transform';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { getChatReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/reasoning-effort';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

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
 * OpenRouter appends `.<base64 JSON naming its endpoint>` to the Gemini thought signatures it
 * returns. Only OpenRouter understands that suffix; Google rejects the whole value as invalid
 * bytes, and Vercel then falls back from a BYOK Vertex key to its own AI Studio key, or fails when
 * routing is restricted. Base64 has no `.`, so everything before it is the signature Google issued.
 */
export function stripOpenRouterGeminiSignatureSuffixes(
  request: OpenRouterChatCompletionRequest,
  providerType: ProviderType
) {
  let stripped = 0;
  for (const message of request.messages) {
    if (!isRecord(message) || !Array.isArray(message.reasoning_details)) {
      continue;
    }
    for (const detail of message.reasoning_details) {
      if (
        isRecord(detail) &&
        detail.type === ReasoningDetailType.Encrypted &&
        detail.format === ReasoningFormat.GoogleGeminiV1 &&
        typeof detail.data === 'string'
      ) {
        const separator = detail.data.indexOf('.');
        if (separator !== -1) {
          detail.data = detail.data.slice(0, separator);
          stripped++;
        }
      }
    }
  }
  // One line per request, however many signatures it carries.
  if (stripped > 0) {
    warnExceptInTest('[stripOpenRouterGeminiSignatureSuffixes] stripped OpenRouter suffixes', {
      model: request.model,
      providerType,
      signatures: stripped,
    });
  }
}

export function applyGeminiReasoningRequestTransform(request: OpenRouterChatCompletionRequest) {
  // The effort comes as `reasoning_effort` or in OpenRouter's `reasoning` object, which Kilo
  // clients send and Gemini does not know.
  const reasoningEffort =
    getChatReasoningEffort(request) ?? (request.reasoning?.enabled === false ? 'none' : undefined);
  const extra = request as typeof request & { google?: unknown };
  delete extra.reasoning_effort;
  delete extra.reasoning;

  if (reasoningEffort !== 'none') {
    const existingGoogle = isRecord(extra.google) ? extra.google : {};
    extra.google = {
      ...existingGoogle,
      thinking_config: {
        ...(reasoningEffort !== undefined ? { thinking_level: reasoningEffort } : {}),
        include_thoughts: true,
      },
      // Without streaming, thoughts and answer share one content string, and
      // only these tags separate them. Streams flag thought chunks instead, and
      // asking for tags there would also put the closing tag in the answer.
      ...(request.stream !== true ? { thought_tag_marker: GEMINI_THOUGHT_TAG_MARKER } : {}),
    };
  }

  mapGeminiReasoningDetails(request);
}
