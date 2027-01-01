import type { ModelUsage, StopReason } from '../../../core/model.js';
import { stopFrom, type Wire, type WirePart } from './wire.js';
import { costOf, readCached } from './usage.js';
import { toBody } from './completions-body.js';
import {
  type ChatCounts,
  isChatCall,
  isChatDelta,
  isChatModel,
  isChatReasoning,
  isChatStop,
  isChatUsage,
} from './events-chat.js';

const stopReasons: Readonly<Record<string, StopReason>> = {
  stop: 'end',
  length: 'maxTokens',
  content_filter: 'refusal',
  tool_calls: 'tools',
};

const asStop = stopFrom(stopReasons);

const readUsage = (usage: ChatCounts): Partial<ModelUsage> => ({
  ...readCached(
    usage.prompt_tokens,
    usage.completion_tokens,
    usage.prompt_tokens_details?.cached_tokens ?? 0
  ),
  ...costOf(usage),
});

/**
 * The empty-choices frame is filtered here rather than in the type. A tuple
 * with a rest element expresses it, but typia then copies the rest on every
 * check, which costs three times as much on the per-token path.
 *
 * A `content` of `""` is a placeholder a provider puts on the frame that
 * carries the thinking, not a word, so only a non-empty one is a text delta.
 * Reading the empty string as an answer would shadow the thinking beside it.
 */
const toDelta = (event: unknown): WirePart | undefined => {
  const said = isChatDelta(event) ? (event.choices[0]?.delta.content ?? undefined) : undefined;
  if (said !== undefined && said.length > 0) {
    return { kind: 'delta', text: said };
  }
  if (!isChatReasoning(event)) {
    return toCall(event);
  }
  const thought = event.choices[0]?.delta;
  const text = thought?.reasoning ?? thought?.reasoning_content ?? undefined;
  return text === undefined ? toCall(event) : { kind: 'reasoning', text };
};

/** The pieces of a call, kept apart from the per-token path above. */
const toCall = (event: unknown): WirePart | undefined => {
  const call = isChatCall(event) ? event.choices[0]?.delta.tool_calls[0] : undefined;
  if (call === undefined) {
    return undefined;
  }
  const text = call.function?.arguments ?? undefined;
  if (call.id === undefined || call.id === null) {
    return text === undefined ? undefined : { kind: 'callArguments', text };
  }
  return {
    kind: 'callStart',
    id: call.id,
    name: call.function?.name ?? '',
    ...(text === undefined || text.length === 0 ? {} : { text }),
  };
};

const toUsage = (event: unknown): Partial<ModelUsage> | undefined =>
  isChatUsage(event) ? readUsage(event.usage) : undefined;

const toStop = (event: unknown): StopReason | undefined =>
  isChatStop(event) ? asStop(event.choices[0]?.finish_reason) : undefined;

const toModel = (event: unknown): string | undefined =>
  isChatModel(event) && event.model.length > 0 ? event.model : undefined;

const completionsWire: Wire = {
  path: '/api/gateway/v1/chat/completions',
  toBody: request => toBody(request),
  toDelta,
  toUsage,
  toModel,
  toStop,
};

export { completionsWire };
