import { createIs } from 'typia';
import type { CostFields, TokenCount } from './usage.js';

/*
 * Chat Completions stream frame shapes and their typia validators.
 *
 * These are the single source of truth for the gateway reader and the remote
 * model adapter. The gateway accepts the minimal shape each provider sends;
 * direct providers extend the same call frames with the index fields they use
 * to address concurrent tool calls.
 */

interface ChatCounts extends CostFields {
  prompt_tokens: TokenCount;
  completion_tokens: TokenCount;
  prompt_tokens_details?: { cached_tokens?: TokenCount | null } | null;
}

interface ChatDeltaEvent {
  choices: { delta: { content?: string | null } }[];
}

/**
 * The relayed providers do not agree on a name for the thinking: OpenRouter
 * sends `reasoning` and others send `reasoning_content`, so both are read.
 */
interface ChatReasoningEvent {
  choices: { delta: { reasoning?: string | null; reasoning_content?: string | null } }[];
}

interface ChatFields {
  choices: {
    delta: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
    };
  }[];
}

interface ChatUsageEvent {
  usage: ChatCounts;
}

/** The last content frame of a choice names why that choice ended. */
interface ChatStopEvent {
  choices: { finish_reason: string }[];
}

/**
 * A call, in pieces. The opening frame carries the identifier and the name, and
 * every frame after it carries another fragment of the arguments. Both may sit
 * on the opening frame, so `callStart` takes the fragment with them.
 *
 * There is no frame that closes a call on this shape. The next one opens the
 * next call, and the end of the stream closes the last.
 */
interface ChatToolCallFragment {
  id?: string | null;
  function?: { name?: string | null; arguments?: string | null } | null;
}

interface ChatCallEvent {
  choices: { delta: { tool_calls: ChatToolCallFragment[] } }[];
}

/** Direct providers address concurrent tool calls by `index`. */
interface IndexedChatToolCallFragment extends ChatToolCallFragment {
  index: number;
}

interface IndexedChatCallEvent {
  choices: { delta: { tool_calls: IndexedChatToolCallFragment[] } }[];
}

interface ChatRefusalEvent {
  choices: { delta: { refusal: string } }[];
}

interface ChatModelEvent {
  model: string;
}

/**
 * The combined shape of every chat frame the stream hot loop reads. All fields
 * are optional so a normal frame validates in one pass; malformed fields make
 * the combined check fail and fall back to the per-field predicates below.
 */
interface ChatFrameToolCallFragment extends ChatToolCallFragment {
  index?: number;
}

interface ChatFrameChoice {
  delta?: {
    content?: string | null;
    reasoning?: string | null;
    reasoning_content?: string | null;
    refusal?: string | null;
    tool_calls?: ChatFrameToolCallFragment[];
  };
  finish_reason?: string | null;
}

interface ChatFrameEvent {
  choices?: ChatFrameChoice[];
  usage?: ChatCounts | null;
  model?: string | null;
}

interface ChatFrameFields {
  /** Content when the delta predicate matched. */
  readonly text: string | undefined;
  /** Reasoning when the reasoning predicate matched. */
  readonly thought: string | undefined;
  readonly refusal: string | undefined;
  readonly calls: readonly ChatToolCallFragment[] | undefined;
  readonly indexedCalls: readonly IndexedChatToolCallFragment[] | undefined;
  readonly finishReason: string | undefined;
  readonly usage: ChatCounts | undefined;
  readonly model: string | undefined;
}

const isChatDelta = createIs<ChatDeltaEvent>();
const isChatReasoning = createIs<ChatReasoningEvent>();
const isChatFields = createIs<ChatFields>();
const isChatUsage = createIs<ChatUsageEvent>();
const isChatStop = createIs<ChatStopEvent>();
const isChatCall = createIs<ChatCallEvent>();
const isIndexedChatCall = createIs<IndexedChatCallEvent>();
const isChatRefusal = createIs<ChatRefusalEvent>();
const isChatModel = createIs<ChatModelEvent>();
const isChatFrame = createIs<ChatFrameEvent>();

const DELTA_VALID = 1;
const CALL_VALID = 2;
const INDEXED_VALID = 4;
const REFUSAL_VALID = 8;
const STOP_VALID = 16;
const ALL_VALID = 31;

const allIndexed = (calls: readonly ChatFrameToolCallFragment[]): boolean => {
  for (const call of calls) {
    if (typeof call.index !== 'number') {
      return false;
    }
  }
  return true;
};

const isIndexedCalls = (
  calls: readonly ChatFrameToolCallFragment[]
): calls is readonly IndexedChatToolCallFragment[] => allIndexed(calls);

const deltaBits = (delta: ChatFrameChoice['delta']): number => {
  if (delta === undefined) {
    return 0;
  }
  const { tool_calls: calls } = delta;
  const callsBits = calls === undefined ? 0 : CALL_VALID | (allIndexed(calls) ? INDEXED_VALID : 0);
  return DELTA_VALID | callsBits | (typeof delta.refusal === 'string' ? REFUSAL_VALID : 0);
};

const choiceBits = (choice: ChatFrameChoice): number => {
  const { delta, finish_reason: finish } = choice;
  return deltaBits(delta) | (typeof finish === 'string' ? STOP_VALID : 0);
};

const scanChoices = (choices: readonly ChatFrameChoice[]): number => {
  let valid = ALL_VALID;
  for (const choice of choices) {
    valid &= choiceBits(choice);
    if (valid === 0) {
      break;
    }
  }
  return valid;
};

const indexedCallsOf = (
  calls: readonly ChatFrameToolCallFragment[] | undefined,
  valid: boolean
): readonly IndexedChatToolCallFragment[] | undefined =>
  valid && calls !== undefined && isIndexedCalls(calls) ? calls : undefined;

const fastFrame = (event: ChatFrameEvent): ChatFrameFields => {
  const { choices, usage, model } = event;
  const bits = choices === undefined ? 0 : scanChoices(choices);
  const first = choices?.[0];
  const firstDelta = first === undefined ? undefined : first.delta;
  const firstFinish = first === undefined ? undefined : first.finish_reason;
  const calls = bits & CALL_VALID ? (firstDelta?.tool_calls ?? []) : undefined;
  return {
    text: bits & DELTA_VALID ? (firstDelta?.content ?? undefined) : undefined,
    thought:
      bits & DELTA_VALID
        ? (firstDelta?.reasoning ?? firstDelta?.reasoning_content ?? undefined)
        : undefined,
    refusal: bits & REFUSAL_VALID ? (firstDelta?.refusal ?? undefined) : undefined,
    calls,
    indexedCalls: indexedCallsOf(calls, (bits & INDEXED_VALID) !== 0),
    finishReason: bits & STOP_VALID && typeof firstFinish === 'string' ? firstFinish : undefined,
    usage: usage ?? undefined,
    model: typeof model === 'string' ? model : undefined,
  };
};

const matchedFrame = (event: unknown) => {
  const delta = isChatDelta(event) ? event : undefined;
  const reasoning = isChatReasoning(event) ? event : undefined;
  const call = isChatCall(event) ? event : undefined;
  const indexed = isIndexedChatCall(event) ? event : undefined;
  const refusal = isChatRefusal(event) ? event : undefined;
  const stop = isChatStop(event) ? event : undefined;
  const usage = isChatUsage(event) ? event : undefined;
  const model = isChatModel(event) ? event : undefined;
  return { delta, reasoning, call, indexed, refusal, stop, usage, model };
};

const fallbackFrame = (event: unknown): ChatFrameFields => {
  const { delta, reasoning, call, indexed, refusal, stop, usage, model } = matchedFrame(event);
  return {
    text: delta?.choices[0]?.delta.content ?? undefined,
    thought:
      reasoning?.choices[0]?.delta.reasoning ??
      reasoning?.choices[0]?.delta.reasoning_content ??
      undefined,
    refusal: refusal?.choices[0]?.delta.refusal ?? undefined,
    calls: call === undefined ? undefined : (call.choices[0]?.delta.tool_calls ?? []),
    indexedCalls: indexed === undefined ? undefined : (indexed.choices[0]?.delta.tool_calls ?? []),
    finishReason: stop?.choices[0]?.finish_reason ?? undefined,
    usage: usage?.usage,
    model: model?.model,
  };
};

const readChatFrame = (event: unknown): ChatFrameFields =>
  isChatFrame(event) ? fastFrame(event) : fallbackFrame(event);

export type {
  ChatCallEvent,
  ChatCounts,
  ChatFields,
  ChatFrameFields,
  ChatRefusalEvent,
  ChatToolCallFragment,
  IndexedChatCallEvent,
};
export {
  isChatCall,
  isChatDelta,
  isChatFields,
  isChatModel,
  isChatReasoning,
  isChatRefusal,
  isChatStop,
  isChatUsage,
  isIndexedChatCall,
  readChatFrame,
};
