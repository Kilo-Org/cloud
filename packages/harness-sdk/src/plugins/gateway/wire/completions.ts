import type { ModelUsage, StopReason } from '../../../core/model.js';
import { stopFrom, type Wire, type WireFrame, type WirePart } from './wire.js';
import { costOf, readCached } from './usage.js';
import { toBody } from './completions-body.js';
import {
  type ChatCounts,
  type ChatFrame,
  type ChatToolCallFragment,
  isChatCall,
  isChatDelta,
  isChatFrame,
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

const reasoningPart = (
  fields: { reasoning?: string | null; reasoning_content?: string | null } | undefined
): WirePart | undefined => {
  const text = fields?.reasoning ?? fields?.reasoning_content ?? undefined;
  return text === undefined ? undefined : { kind: 'reasoning', text };
};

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
  const said = (isChatDelta(event) ? event.choices[0]?.delta.content : undefined) ?? undefined;
  if (said !== undefined && said.length > 0) {
    return { kind: 'delta', text: said };
  }
  if (!isChatReasoning(event)) {
    return toCall(event);
  }
  return reasoningPart(event.choices[0]?.delta) ?? toCall(event);
};

const callPart = (call: ChatToolCallFragment | undefined): WirePart | undefined => {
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

/** The pieces of a call, kept apart from the per-token path above. */
const toCall = (event: unknown): WirePart | undefined => {
  const call = isChatCall(event) ? event.choices[0]?.delta.tool_calls[0] : undefined;
  return callPart(call);
};

const toUsage = (event: unknown): Partial<ModelUsage> | undefined =>
  isChatUsage(event) ? readUsage(event.usage) : undefined;

const toStop = (event: unknown): StopReason | undefined =>
  isChatStop(event) ? asStop(event.choices[0]?.finish_reason) : undefined;

const toModel = (event: unknown): string | undefined =>
  isChatModel(event) && event.model.length > 0 ? event.model : undefined;

const chatCall = (
  choices: ChatFrame['choices'],
  delta: ChatFrame['choices'][number]['delta']
): WirePart | undefined => {
  const { tool_calls: calls } = delta;
  if (calls === undefined || choices.some(choice => choice.delta.tool_calls === undefined)) {
    return;
  }
  return callPart(calls[0]);
};

const framePart = (
  choices: ChatFrame['choices'],
  delta: ChatFrame['choices'][number]['delta'] | undefined
): WirePart | undefined => {
  const said = delta?.content ?? undefined;
  if (said !== undefined && said.length > 0) {
    return { kind: 'delta', text: said };
  }
  const thought = reasoningPart(delta);
  if (thought !== undefined) {
    return thought;
  }
  return delta === undefined ? undefined : chatCall(choices, delta);
};

const frameStop = (
  choices: ChatFrame['choices'],
  choice: ChatFrame['choices'][number] | undefined
): StopReason | undefined => {
  if (choices.length === 1) {
    const finish = choice?.finish_reason;
    return typeof finish === 'string' ? asStop(finish) : undefined;
  }
  for (const entry of choices) {
    if (typeof entry?.finish_reason !== 'string') {
      return;
    }
  }
  const { 0: first } = choices;
  const finish = first?.finish_reason;
  return typeof finish === 'string' ? asStop(finish) : undefined;
};

const readValidatedFrame = (event: ChatFrame, frame: WireFrame): void => {
  const { choices } = event;
  const { 0: choice } = choices;
  const delta = choice?.delta;
  frame.part = framePart(choices, delta);
  const { usage, model } = event;
  frame.usage = usage === undefined || usage === null ? undefined : readUsage(usage);
  frame.stop = frameStop(choices, choice);
  frame.model = model !== undefined && model.length > 0 ? model : undefined;
};

const readFrame = (event: unknown, frame: WireFrame): void => {
  if (isChatFrame(event)) {
    readValidatedFrame(event, frame);
    return;
  }
  frame.part = toDelta(event);
  frame.usage = toUsage(event);
  frame.stop = toStop(event);
  frame.model = toModel(event);
};

const completionsWire: Wire = {
  path: '/api/gateway/v1/chat/completions',
  toBody,
  toDelta,
  toUsage,
  toModel,
  toStop,
  readFrame,
};

export { completionsWire };
