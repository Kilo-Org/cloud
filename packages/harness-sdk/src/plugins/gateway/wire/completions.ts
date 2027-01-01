import type { ModelUsage, StopReason } from '../../../core/model.js';
import { stopFrom, type Wire, type WireFrame, type WirePart } from './wire.js';
import { costOf, readCached } from './usage.js';
import { toBody } from './completions-body.js';
import { type ChatCounts, type ChatFrameFields, readChatFrame } from './events-chat.js';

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
const toDelta = (frame: ChatFrameFields): WirePart | undefined => {
  const said = frame.text;
  if (said !== undefined && said.length > 0) {
    return { kind: 'delta', text: said };
  }
  if (frame.thought !== undefined) {
    return { kind: 'reasoning', text: frame.thought };
  }
  return toCall(frame);
};

/** The pieces of a call, kept apart from the per-token path above. */
const toCall = (frame: ChatFrameFields): WirePart | undefined => {
  const call = frame.calls?.[0];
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

const usageOf = (frame: ChatFrameFields): Partial<ModelUsage> | undefined =>
  frame.usage === undefined ? undefined : readUsage(frame.usage);

const stopOf = (frame: ChatFrameFields): StopReason | undefined => asStop(frame.finishReason);

const modelOf = (frame: ChatFrameFields): string | undefined =>
  frame.model !== undefined && frame.model.length > 0 ? frame.model : undefined;

interface ChatCompletionsRead {
  readonly frame: ChatFrameFields;
  readonly result: WireFrame;
}

/** Reads one frame once for both the gateway methods and the remote chat wire. */
const readChatCompletions = (event: unknown): ChatCompletionsRead => {
  const frame = readChatFrame(event);
  return {
    frame,
    result: {
      usage: usageOf(frame),
      stop: stopOf(frame),
      model: modelOf(frame),
      part: toDelta(frame),
      parts: undefined,
    },
  };
};

const completionsWire = {
  path: '/api/gateway/v1/chat/completions',
  toBody,
  readFrame: event => readChatCompletions(event).result,
  toDelta: event => toDelta(readChatFrame(event)),
  toUsage: event => usageOf(readChatFrame(event)),
  toModel: event => modelOf(readChatFrame(event)),
  toStop: event => stopOf(readChatFrame(event)),
} satisfies Wire;

export type { ChatCompletionsRead };
export { completionsWire, readChatCompletions };
