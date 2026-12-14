import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { PromptInfo } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

export function extractFimPromptInfo(body: { prompt: string; suffix?: string | null }): PromptInfo {
  return {
    system_prompt_length: (body.suffix || '').length + body.prompt.length,
    system_prompt_kind: null,
  };
}

/** An input item with a role, as both the chat and the responses APIs use. */
function isRoleMessage(value: unknown): value is { role?: unknown; content?: unknown } {
  return typeof value === 'object' && value !== null && 'role' in value;
}

/** Joins the text of a message content, which is a string or a list of content parts. */
function textFromPromptContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: unknown[] = content;
  const texts: string[] = [];
  for (const part of parts) {
    // The text payload field is always `text`; its part type differs per API
    // (`text` for chat and messages, `input_text` for responses). Non-text
    // parts (images, tool output) carry no `text` field.
    if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
      texts.push(part.text);
    }
  }
  return texts.join('\n');
}

/**
 * The text of the last `user` turn, scanning from the end of the input list. A turn's content is
 * in `content`, or in `parts` for `generateContent`.
 */
function lastUserTurnText(input: unknown): string | null {
  if (typeof input === 'string') return input; // responses accepts a plain prompt string
  if (!Array.isArray(input)) return null;
  const messages: unknown[] = input;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isRoleMessage(message) && message.role === 'user') {
      return textFromPromptContent(
        'parts' in message && message.content === undefined ? message.parts : message.content
      );
    }
  }
  return null;
}

/**
 * The request shapes that carry a user prompt. The body is typed structurally
 * because only the three gateway kinds pass through here, and FIM's `prompt`
 * body is not part of `GatewayRequest`.
 */
type PromptBearingRequest = {
  kind: GatewayChatApiKind | 'fim_completions';
  body: { messages?: unknown; input?: unknown; prompt?: unknown; contents?: unknown };
};

/**
 * The last user turn's text, which bouncer hashes into a prompt SimHash.
 * Chat Completions and Messages carry it in `messages`, Responses in `input`
 * (a prompt string or an input-item list), `generateContent` in `contents`, FIM in
 * `prompt`. Null when the request carries no user text.
 */
export function lastUserPromptText(request: PromptBearingRequest): string | null {
  if (request.kind === 'responses') return lastUserTurnText(request.body.input);
  if (request.kind === 'generate_content') return lastUserTurnText(request.body.contents);
  if (request.kind === 'fim_completions') {
    return typeof request.body.prompt === 'string' ? request.body.prompt : null;
  }
  return lastUserTurnText(request.body.messages);
}

/**
 * True when the request asked for token-level probabilities, which bouncer
 * reads as a distillation signal. No gateway request type declares all these
 * fields (Messages declares none), so read them structurally. `generateContent`
 * asks in its `generationConfig`.
 */
export function requestedLogprobs(body: unknown): boolean {
  if (!isRecord(body)) return false;
  const logitBias = body.logit_bias;
  const generationConfig = isRecord(body.generationConfig) ? body.generationConfig : undefined;
  return (
    Boolean(body.logprobs) ||
    Boolean(body.top_logprobs) ||
    Boolean(generationConfig?.responseLogprobs) ||
    (typeof logitBias === 'object' && logitBias !== null && Object.keys(logitBias).length > 0)
  );
}

/**
 * The `n` sampling parameter, `generateContent`'s `candidateCount`, or null when the request did
 * not set one.
 */
export function requestedSamples(body: unknown): number | null {
  if (!isRecord(body)) return null;
  const generationConfig = isRecord(body.generationConfig) ? body.generationConfig : undefined;
  const samples = body.n ?? generationConfig?.candidateCount;
  return typeof samples === 'number' ? samples : null;
}

function reasoningBudgetBucket(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 1_000) return 'le1k';
  if (value <= 4_000) return 'le4k';
  if (value <= 16_000) return 'le16k';
  if (value <= 64_000) return 'le64k';
  return 'gt64k';
}

/**
 * The Vercel inference region set on the upstream request. Clients cannot send `providerOptions`,
 * so the value always comes from `applyVercelSettings` and stays within the known regions.
 */
export function extractInferenceRegion(body: GatewayRequest['body']): string | null {
  const inferenceRegion = body.providerOptions?.gateway?.inferenceRegion;
  return inferenceRegion?.scope === 'zone' ? inferenceRegion.geoRegion : null;
}

/**
 * Bounded labels for requested thinking, effort, and reasoning (in that order).
 * Never persist client-provided strings. When effort aliases coexist, prefer
 * Anthropic output_config, then Chat Completions, then the reasoning object,
 * then `generateContent`'s thinking level.
 */
export function extractReasoningSetting(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const labels: string[] = [];
  const thinking = isRecord(body.thinking) ? body.thinking : undefined;
  if (
    thinking?.type === 'enabled' ||
    thinking?.type === 'adaptive' ||
    thinking?.type === 'disabled'
  ) {
    const bucket = reasoningBudgetBucket(thinking.budget_tokens);
    labels.push(`thinking:${thinking.type}${bucket ? `:${bucket}` : ''}`);
  }
  const generationConfig = isRecord(body.generationConfig) ? body.generationConfig : undefined;
  const thinkingConfig = isRecord(generationConfig?.thinkingConfig)
    ? generationConfig.thinkingConfig
    : undefined;
  if (typeof thinkingConfig?.thinkingBudget === 'number') {
    const budget = thinkingConfig.thinkingBudget;
    const bucket = budget === -1 ? 'dynamic' : reasoningBudgetBucket(budget);
    labels.push(
      budget === 0 ? 'thinking:disabled' : `thinking:enabled${bucket ? `:${bucket}` : ''}`
    );
  }

  const outputConfig = isRecord(body.output_config) ? body.output_config : undefined;
  const reasoning = isRecord(body.reasoning) ? body.reasoning : undefined;
  const thinkingLevel =
    typeof thinkingConfig?.thinkingLevel === 'string'
      ? thinkingConfig.thinkingLevel.toLowerCase()
      : undefined;
  const effort =
    outputConfig?.effort ?? body.reasoning_effort ?? reasoning?.effort ?? thinkingLevel;
  if (typeof effort === 'string') {
    switch (effort) {
      case 'none':
      case 'minimal':
      case 'low':
      case 'medium':
      case 'high':
      case 'xhigh':
      case 'max':
        labels.push(`effort:${effort}`);
        break;
      default:
        labels.push('effort:other');
    }
  }

  if (reasoning?.enabled === false) labels.push('reasoning:disabled');
  const bucket = reasoningBudgetBucket(reasoning?.max_tokens);
  if (bucket) labels.push(`reasoning:budget:${bucket}`);
  return labels.length > 0 ? labels.join('+') : null;
}

export function extractEmbeddingPromptInfo(): PromptInfo {
  return { system_prompt_length: 0, system_prompt_kind: null };
}
