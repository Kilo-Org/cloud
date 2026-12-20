import type { ModelUsage, StopReason } from '../../../core/model.js';
import { toBody } from './messages-body.js';
import { stopFrom, type Wire, type WirePart } from './wire.js';
import { costOf, type Counts, set } from './usage.js';
import {
  type MessagesUsage,
  isMessagesBlockEnd,
  isMessagesCallArguments,
  isMessagesCallStart,
  isMessagesDelta,
  isMessagesModel,
  isMessagesRedacted,
  isMessagesSignature,
  isMessagesStart,
  isMessagesStop,
  isMessagesThinking,
  isMessagesUsage,
} from './events-messages.js';

/**
 * Why this shape says the model stopped. `pause_turn` is not mapped: nothing
 * here has produced one, and naming it would claim a meaning nothing has
 * tested.
 *
 * The keys are strings and not `Anthropic.StopReason`. The union trails the
 * provider: at 0.104.1 it did not carry `model_context_window_exceeded`, which
 * the provider documents and sends, and 0.137.0 adds it. The next name either
 * the provider or a relay between puts on a stop reason would arrive the same
 * way, and a shape that drops what it read is worse than one that maps a name
 * the SDK has not published yet. The two OpenAI shapes have no such gap;
 * keeping all three the same way is worth more than one of them typechecking
 * against a vendor list.
 */
const stopReasons: Readonly<Record<string, StopReason>> = {
  end_turn: 'end',
  stop_sequence: 'end',
  max_tokens: 'maxTokens',
  /* A second wall, and the provider's own guidance is to treat it as
     truncated: the answer stopped because the model's window filled, not
     because `max_tokens` did. Both leave half a sentence, which is what
     `maxTokens` names here. */
  model_context_window_exceeded: 'maxTokens',
  refusal: 'refusal',
  tool_use: 'tools',
};

const asStop = stopFrom(stopReasons);

const readUsage = (usage: MessagesUsage): Partial<ModelUsage> => {
  const counts: Counts = {};
  set(counts, 'inputTokens', usage.input_tokens);
  set(counts, 'outputTokens', usage.output_tokens);
  set(counts, 'cacheReadTokens', usage.cache_read_input_tokens);
  set(counts, 'cacheWriteTokens', usage.cache_creation_input_tokens);
  return { ...counts, ...costOf(usage) };
};

const toDelta = (event: unknown): WirePart | undefined => {
  if (isMessagesDelta(event)) {
    return { kind: 'delta', text: event.delta.text };
  }
  if (isMessagesThinking(event)) {
    return { kind: 'reasoning', text: event.delta.thinking };
  }
  if (isMessagesSignature(event)) {
    return { kind: 'reasoning', text: '', signature: event.delta.signature };
  }
  if (isMessagesRedacted(event)) {
    return { kind: 'redacted', data: event.content_block.data };
  }
  return toCall(event);
};

/** The three frames of a tool call, kept apart from the per-token path above. */
const toCall = (event: unknown): WirePart | undefined => {
  if (isMessagesCallStart(event)) {
    return { kind: 'callStart', id: event.content_block.id, name: event.content_block.name };
  }
  if (isMessagesCallArguments(event)) {
    return { kind: 'callArguments', text: event.delta.partial_json };
  }
  return isMessagesBlockEnd(event) ? { kind: 'callEnd' } : undefined;
};

const toUsage = (event: unknown): Partial<ModelUsage> | undefined => {
  if (isMessagesStart(event)) {
    return readUsage(event.message.usage);
  }
  return isMessagesUsage(event) ? readUsage(event.usage) : undefined;
};

const toStop = (event: unknown): StopReason | undefined =>
  isMessagesStop(event) ? asStop(event.delta.stop_reason) : undefined;

const toModel = (event: unknown): string | undefined =>
  isMessagesModel(event) && event.message.model.length > 0 ? event.message.model : undefined;

const messagesWire: Wire = {
  path: '/api/gateway/v1/messages',
  toBody,
  toDelta,
  toUsage,
  toModel,
  toStop,
};

export { messagesWire };
