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
 * A whole chat frame, in the shapes a normal streamed token takes. The single
 * combined check lets a reader validate the frame once and read every field
 * it carries from that validated object.
 *
 * It checks optional fields without reading them when they are absent, so the
 * ordinary token path stays cheaper than the individual validators. Frame
 * shapes outside this check fall back to the individual checks below, which
 * keep the provider tolerances exact.
 */
interface ChatFrame {
  model?: string;
  choices: {
    delta: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      refusal?: string | null;
      tool_calls?: ChatToolCallFragment[];
    };
    finish_reason?: string | null;
  }[];
  usage?: ChatCounts | null;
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
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isUint32 = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4_294_967_295;

const isUndefinedOrString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

const isStringOrNullOrUndefined = (value: unknown): boolean =>
  typeof value === 'string' || value === null || value === undefined;

const isUint32OrNullOrUndefined = (value: unknown): boolean =>
  value === null || value === undefined || isUint32(value);

const isRecordOrNullOrUndefined = (
  value: unknown
): value is Record<string, unknown> | null | undefined =>
  value === null || value === undefined || isRecord(value);

const matchesOptional = (
  object: Record<string, unknown>,
  key: string,
  matches: (value: unknown) => boolean
): boolean => !(key in object) || matches(object[key]);

const isPromptTokensDetails = (value: unknown): boolean =>
  isRecordOrNullOrUndefined(value) &&
  (value === null ||
    value === undefined ||
    matchesOptional(value, 'cached_tokens', isUint32OrNullOrUndefined));

const isChatCounts = (value: unknown): boolean =>
  isRecord(value) &&
  'prompt_tokens' in value &&
  isUint32(value['prompt_tokens']) &&
  'completion_tokens' in value &&
  isUint32(value['completion_tokens']) &&
  matchesOptional(value, 'prompt_tokens_details', isPromptTokensDetails);

const isChatFunction = (value: unknown): boolean =>
  isRecordOrNullOrUndefined(value) &&
  (value === null ||
    value === undefined ||
    (matchesOptional(value, 'name', isStringOrNullOrUndefined) &&
      matchesOptional(value, 'arguments', isStringOrNullOrUndefined)));

const isChatToolCallFragment = (value: unknown): boolean =>
  isRecord(value) &&
  matchesOptional(value, 'id', isStringOrNullOrUndefined) &&
  matchesOptional(value, 'function', isChatFunction);

const isChatToolCalls = (value: unknown): boolean =>
  Array.isArray(value) && value.every(isChatToolCallFragment);

const isChatChoiceDelta = (value: unknown): boolean =>
  isRecord(value) &&
  matchesOptional(value, 'content', isStringOrNullOrUndefined) &&
  matchesOptional(value, 'reasoning', isStringOrNullOrUndefined) &&
  matchesOptional(value, 'reasoning_content', isStringOrNullOrUndefined) &&
  matchesOptional(value, 'refusal', isStringOrNullOrUndefined) &&
  matchesOptional(value, 'tool_calls', isChatToolCalls);

const isChatChoice = (value: unknown): boolean =>
  isRecord(value) &&
  'delta' in value &&
  isChatChoiceDelta(value['delta']) &&
  matchesOptional(value, 'finish_reason', isStringOrNullOrUndefined);

const isChatChoices = (value: unknown): boolean =>
  Array.isArray(value) && value.every(isChatChoice);

const isChatUsageOrNullish = (value: unknown): boolean =>
  value === null || value === undefined || isChatCounts(value);

const isChatFrame = (input: unknown): input is ChatFrame =>
  isRecord(input) &&
  matchesOptional(input, 'model', isUndefinedOrString) &&
  'choices' in input &&
  isChatChoices(input['choices']) &&
  matchesOptional(input, 'usage', isChatUsageOrNullish);

export type {
  ChatCallEvent,
  ChatCounts,
  ChatFields,
  ChatFrame,
  ChatRefusalEvent,
  ChatToolCallFragment,
  IndexedChatCallEvent,
};
export {
  isChatCall,
  isChatDelta,
  isChatFields,
  isChatFrame,
  isChatModel,
  isChatReasoning,
  isChatRefusal,
  isChatStop,
  isChatUsage,
  isIndexedChatCall,
};
