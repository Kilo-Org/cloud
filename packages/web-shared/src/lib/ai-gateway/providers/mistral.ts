import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { dropToolStrictProperties } from '@kilocode/web-shared/lib/ai-gateway/tool-calling';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { isReasoningExplicitlyDisabled } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { ReasoningFormat } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/format';
import {
  ReasoningDetailType,
  type ReasoningDetailText,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-details';

export function isMistralModel(model: string) {
  return model.includes('mistral');
}
export function isCodestralModel(model: string) {
  return model.includes('codestral');
}

export function dropNanoTemperature(request: GatewayRequest) {
  if ('temperature' in request.body) delete request.body.temperature;
  if (request.kind !== 'generate_content') return;

  // extra_body is merged after snake-case normalization and may share nested config objects.
  const body: Record<string, unknown> = request.body;
  for (const key of ['generationConfig', 'generation_config']) {
    const config = body[key];
    if (!isRecord(config) || !('temperature' in config)) continue;
    const copy = { ...config };
    delete copy.temperature;
    body[key] = copy;
  }
}

export function applyMistralModelSettings(requestToMutate: GatewayRequest) {
  if (requestToMutate.kind !== 'chat_completions') {
    return;
  }

  // mistral doesn't support strict for our schema
  dropToolStrictProperties(requestToMutate.body);
}

/** Message fields that carry the legacy reasoning string, in fallback order. */
const LEGACY_REASONING_TEXT_FIELDS = ['reasoning_content', 'reasoning'] as const;

function reasoningTextOf(message: Record<string, unknown>): string {
  const detailsText = Array.isArray(message.reasoning_details)
    ? message.reasoning_details
        .map(detail =>
          isRecord(detail) &&
          detail.type === ReasoningDetailType.Text &&
          typeof detail.text === 'string'
            ? detail.text
            : ''
        )
        .join('')
    : '';
  if (detailsText) return detailsText;
  // Details without text, such as only summaries, fall back to the legacy reasoning strings.
  for (const field of LEGACY_REASONING_TEXT_FIELDS) {
    const value = message[field];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

function contentChunksOf(content: unknown): unknown[] {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string' && content.length > 0) return [{ type: 'text', text: content }];
  return [];
}

/** Message fields that carry reasoning. Mistral rejects them, so their text is replayed as a
 * `thinking` chunk instead. */
const MESSAGE_REASONING_FIELDS = ['reasoning_details', ...LEGACY_REASONING_TEXT_FIELDS];

/** The effort the Mistral thinking transform sends when the request carries none. */
const MISTRAL_DEFAULT_REASONING_EFFORT = 'high';

/**
 * Sets the effort the Mistral thinking transform would otherwise default to, so that steps
 * before it, such as a custom LLM's `reasoning_effort_map`, see the effort Mistral receives.
 */
export function applyMistralDefaultReasoningEffort(request: GatewayRequest) {
  if (request.kind !== 'chat_completions' || isReasoningExplicitlyDisabled(request)) return;
  const body = request.body;
  if ((body.reasoning?.effort ?? body.reasoning_effort) == null) {
    body.reasoning_effort = MISTRAL_DEFAULT_REASONING_EFFORT;
  }
}

/**
 * Inverse of the Mistral thinking response transform, for Mistral's Chat Completions API:
 * replays assistant reasoning as the `thinking` content chunk Mistral expects back and carries
 * OpenRouter's `reasoning` object over as `reasoning_effort`. Other fields Mistral rejects are
 * left to the definition's `remove_from_body`.
 */
export function applyMistralThinkingRequestTransform(request: GatewayRequest) {
  if (request.kind !== 'chat_completions') return;
  const body = request.body;
  // Mistral reasons only when asked to, while OpenRouter's reasoning models reason by default.
  body.reasoning_effort = isReasoningExplicitlyDisabled(request)
    ? 'none'
    : (body.reasoning?.effort ?? body.reasoning_effort ?? MISTRAL_DEFAULT_REASONING_EFFORT);
  delete body.reasoning;

  for (const message of body.messages) {
    const record = message as unknown as Record<string, unknown>;
    const thinking = message.role === 'assistant' ? reasoningTextOf(record) : '';
    for (const field of MESSAGE_REASONING_FIELDS) delete record[field];
    if (!thinking) continue;
    record.content = [
      { type: 'thinking', thinking: [{ type: 'text', text: thinking }] },
      ...contentChunksOf(record.content),
    ];
  }
}

/**
 * Mistral sends reasoning as `thinking` chunks in a content list, and streams the answer as
 * text chunks in the same list until it switches to plain string content. Moves the thinking
 * to `reasoning_details` and leaves the answer as a content string.
 */
export function mapMistralThinkingToReasoningDetails(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.content)) return;
  let thinking = '';
  let text = '';
  for (const chunk of value.content) {
    if (!isRecord(chunk)) continue;
    if (chunk.type === 'thinking' && Array.isArray(chunk.thinking)) {
      for (const inner of chunk.thinking) {
        if (isRecord(inner) && typeof inner.text === 'string') thinking += inner.text;
      }
    } else if (chunk.type === 'text' && typeof chunk.text === 'string') {
      text += chunk.text;
    }
  }
  value.content = text.length > 0 ? text : null;
  if (thinking.length > 0) {
    value.reasoning_details = [
      {
        type: ReasoningDetailType.Text,
        text: thinking,
        index: 0,
        format: ReasoningFormat.Unknown,
      } satisfies ReasoningDetailText,
    ];
  }
}
