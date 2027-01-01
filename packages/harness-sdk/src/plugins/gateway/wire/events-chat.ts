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
  /** Delta fields when the shared fields predicate matched. */
  readonly fields:
    | { readonly content: string | undefined; readonly reasoning: string | undefined }
    | undefined;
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

interface ChoiceSummary {
  firstDelta: ChatFrameChoice['delta'] | undefined;
  firstStop: string | undefined;
  deltaValid: boolean;
  callValid: boolean;
  indexedValid: boolean;
  refusalValid: boolean;
  stopValid: boolean;
}

const scanChoice = (choice: ChatFrameChoice) => {
  const { delta, finish_reason: finish } = choice;
  const calls = delta?.tool_calls;
  const callValid = delta !== undefined && calls !== undefined;
  return {
    delta,
    stop: typeof finish === 'string' ? finish : undefined,
    deltaValid: delta !== undefined,
    callValid,
    indexedValid: callValid && calls.every(call => typeof call.index === 'number'),
    refusalValid: delta !== undefined && typeof delta.refusal === 'string',
    stopValid: typeof finish === 'string',
  };
};

const emptySummary = (): ChoiceSummary => ({
  firstDelta: undefined,
  firstStop: undefined,
  deltaValid: true,
  callValid: true,
  indexedValid: true,
  refusalValid: true,
  stopValid: true,
});

const mergeChoice = (
  summary: ChoiceSummary,
  choice: ChatFrameChoice,
  firstChoice: boolean
): void => {
  const scan = scanChoice(choice);
  if (firstChoice) {
    summary.firstDelta = scan.delta;
    summary.firstStop = scan.stop;
  }
  summary.deltaValid &&= scan.deltaValid;
  summary.callValid &&= scan.callValid;
  summary.indexedValid &&= scan.indexedValid;
  summary.refusalValid &&= scan.refusalValid;
  summary.stopValid &&= scan.stopValid;
};

const noChoices = (): ChoiceSummary => ({
  firstDelta: undefined,
  firstStop: undefined,
  deltaValid: false,
  callValid: false,
  indexedValid: false,
  refusalValid: false,
  stopValid: false,
});

const scanChoices = (choices: readonly ChatFrameChoice[] | undefined): ChoiceSummary => {
  const summary = choices === undefined ? noChoices() : emptySummary();
  let first = true;
  for (const choice of choices ?? []) {
    mergeChoice(summary, choice, first);
    first = false;
  }
  return summary;
};

const isIndexedCalls = (
  calls: readonly ChatFrameToolCallFragment[]
): calls is readonly IndexedChatToolCallFragment[] =>
  calls.every(call => typeof call.index === 'number');

const indexedOf = (
  calls: readonly ChatFrameToolCallFragment[] | undefined,
  valid: boolean
): readonly IndexedChatToolCallFragment[] | undefined =>
  valid && calls !== undefined && isIndexedCalls(calls) ? calls : undefined;

const fastFrame = (event: ChatFrameEvent): ChatFrameFields => {
  const scan = scanChoices(event.choices);
  const content = scan.deltaValid ? (scan.firstDelta?.content ?? undefined) : undefined;
  const reasoning = scan.deltaValid
    ? (scan.firstDelta?.reasoning ?? scan.firstDelta?.reasoning_content ?? undefined)
    : undefined;
  const calls = scan.callValid ? (scan.firstDelta?.tool_calls ?? []) : undefined;
  return {
    text: content,
    thought: reasoning,
    fields: scan.deltaValid ? { content, reasoning } : undefined,
    refusal: scan.refusalValid ? (scan.firstDelta?.refusal ?? undefined) : undefined,
    calls,
    indexedCalls: indexedOf(calls, scan.indexedValid),
    finishReason: scan.stopValid ? scan.firstStop : undefined,
    usage: event.usage ?? undefined,
    model: typeof event.model === 'string' ? event.model : undefined,
  };
};

const matchedFrame = (event: unknown) => {
  const delta = isChatDelta(event) ? event : undefined;
  const reasoning = isChatReasoning(event) ? event : undefined;
  const fields = isChatFields(event) ? event : undefined;
  const call = isChatCall(event) ? event : undefined;
  const indexed = isIndexedChatCall(event) ? event : undefined;
  const refusal = isChatRefusal(event) ? event : undefined;
  const stop = isChatStop(event) ? event : undefined;
  const usage = isChatUsage(event) ? event : undefined;
  const model = isChatModel(event) ? event : undefined;
  return { delta, reasoning, fields, call, indexed, refusal, stop, usage, model };
};

const fallbackFrame = (event: unknown): ChatFrameFields => {
  const { delta, reasoning, fields, call, indexed, refusal, stop, usage, model } =
    matchedFrame(event);
  const fieldContent = fields?.choices[0]?.delta.content ?? undefined;
  const fieldReasoning =
    fields?.choices[0]?.delta.reasoning ?? fields?.choices[0]?.delta.reasoning_content ?? undefined;
  return {
    text: delta?.choices[0]?.delta.content ?? undefined,
    thought:
      reasoning?.choices[0]?.delta.reasoning ??
      reasoning?.choices[0]?.delta.reasoning_content ??
      undefined,
    fields: fields === undefined ? undefined : { content: fieldContent, reasoning: fieldReasoning },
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
