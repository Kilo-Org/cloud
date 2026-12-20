import { createIs } from 'typia';
import type { CostFields, TokenCount } from './usage.js';

/*
 * Provider stream frame shapes and their typia validators.
 *
 * These are the single source of truth for the gateway readers and the remote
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

const isChatDelta = createIs<ChatDeltaEvent>();
const isChatReasoning = createIs<ChatReasoningEvent>();
const isChatFields = createIs<ChatFields>();
const isChatUsage = createIs<ChatUsageEvent>();
const isChatStop = createIs<ChatStopEvent>();
const isChatCall = createIs<ChatCallEvent>();
const isIndexedChatCall = createIs<IndexedChatCallEvent>();
const isChatRefusal = createIs<ChatRefusalEvent>();
const isChatModel = createIs<ChatModelEvent>();

interface ResponsesCounts extends CostFields {
  input_tokens: TokenCount;
  output_tokens: TokenCount;
  input_tokens_details?: { cached_tokens?: TokenCount | null } | null;
}

/** This shape names its frames, so the two events are matched on `type`. */
interface ResponsesDeltaEvent {
  type: 'response.output_text.delta';
  delta: string;
}

/**
 * The frame that carries the counts, which is either frame that ends an answer:
 * one stopped at the wall reports them exactly as a finished one does. Reading
 * only the finished one counts a truncated answer as zero, and the session then
 * believes its window is empty.
 */
interface ResponsesCompletedEvent {
  type: 'response.completed' | 'response.incomplete';
  response: { usage: ResponsesCounts };
}

/** The frame that says the answer ended, and names the wall when it hit one. */
interface ResponsesEndEvent {
  type: 'response.completed' | 'response.incomplete' | 'response.failed';
  response: { status?: string | null; incomplete_details?: { reason?: string | null } | null };
}

/**
 * This shape streams the thinking under a name of its own, and under two of
 * them: `reasoning_summary_text` when the provider returns a summary, and
 * `reasoning` when it returns the thinking itself. The kilo gateway relays
 * Anthropic through this shape and sends the second.
 */
interface ResponsesReasoningEvent {
  type: 'response.reasoning_summary_text.delta' | 'response.reasoning.delta';
  delta: string;
}

/**
 * The finished reasoning item, which is where the encrypted copy arrives. The
 * summary streamed in pieces before it; this closes the block, the way a
 * signature does on the Anthropic shape.
 */
interface ResponsesReasoningDoneEvent {
  type: 'response.output_item.done';
  item: { type: 'reasoning'; id: string; encrypted_content: string };
}

/** The item that opens a call. `call_id` names the call; `id` names the item. */
interface ResponsesCallStartEvent {
  type: 'response.output_item.added';
  item: { type: 'function_call'; call_id: string; name: string; arguments?: string };
}

/** One fragment of the arguments, as text. */
interface ResponsesCallArgumentsEvent {
  type: 'response.function_call_arguments.delta';
  delta: string;
}

/** The finished call item. The arguments already streamed, so this only closes. */
interface ResponsesCallEndEvent {
  type: 'response.output_item.done';
  item: { type: 'function_call' };
}

interface IndexedResponsesCallStartEvent extends ResponsesCallStartEvent {
  output_index: number;
}

interface IndexedResponsesCallArgumentsEvent extends ResponsesCallArgumentsEvent {
  output_index: number;
}

interface IndexedResponsesCallEndEvent extends ResponsesCallEndEvent {
  output_index: number;
}

type IndexedResponseCall =
  | IndexedResponsesCallStartEvent
  | IndexedResponsesCallArgumentsEvent
  | IndexedResponsesCallEndEvent;

interface ResponsesRefusalEvent {
  type: 'response.refusal.delta';
  delta: string;
}

interface ResponsesFailureEvent {
  type: 'error';
  message: string;
}

type ResponsesFailure =
  | ResponsesFailureEvent
  | { type: 'response.failed'; response: { status: 'failed' } };

interface ResponsesModelEvent {
  response: { model: string };
}

const isResponsesDelta = createIs<ResponsesDeltaEvent>();
const isResponsesCallStart = createIs<ResponsesCallStartEvent>();
const isResponsesCallArguments = createIs<ResponsesCallArgumentsEvent>();
const isResponsesCallEnd = createIs<ResponsesCallEndEvent>();
const isIndexedResponseCall = createIs<IndexedResponseCall>();
const isResponsesCompleted = createIs<ResponsesCompletedEvent>();
const isResponsesEnd = createIs<ResponsesEndEvent>();
const isResponsesReasoning = createIs<ResponsesReasoningEvent>();
const isResponsesReasoningDone = createIs<ResponsesReasoningDoneEvent>();
const isResponsesRefusal = createIs<ResponsesRefusalEvent>();
const isResponsesFailure = createIs<ResponsesFailure>();
const isResponsesModel = createIs<ResponsesModelEvent>();

/**
 * The shapes are matched structurally, not by a `type` discriminator: gateways
 * relay a dozen models and only agree on where the numbers sit, not on how the
 * frames are named. Extra fields are allowed; typia's `is` ignores them.
 */
interface MessagesUsage extends CostFields {
  input_tokens?: TokenCount | null;
  output_tokens?: TokenCount | null;
  cache_read_input_tokens?: TokenCount | null;
  cache_creation_input_tokens?: TokenCount | null;
}

interface MessagesDeltaEvent {
  delta: { text: string };
}

/** A thinking block streams under its own field, so the two never collide. */
interface MessagesThinkingEvent {
  delta: { thinking: string };
}

/**
 * The signature closes a thinking block. It arrives on its own event, with no
 * thinking on it, so it is read on its own and never mixed into the text.
 */
interface MessagesSignatureEvent {
  delta: { signature: string };
}

/**
 * Thinking the provider encrypted. Unlike a thinking block it arrives whole, at
 * the start of the block, and there is nothing to accumulate.
 */
interface MessagesRedactedEvent {
  content_block: { type: 'redacted_thinking'; data: string };
}

/** The block that opens a call. The arguments follow it, a fragment at a time. */
interface MessagesCallStartEvent {
  content_block: {
    type: 'tool_use';
    id: string;
    name: string;
    input?: Record<string, unknown>;
  };
}

/** One fragment of the arguments, as text. This shape streams them as JSON. */
interface MessagesCallArgumentsEvent {
  delta: { partial_json: string };
}

/** The end of any block. It closes a call when one is open, and nothing when not. */
interface MessagesBlockEndEvent {
  type: 'content_block_stop';
}

interface MessagesUsageEvent {
  usage: MessagesUsage;
}

/** `message_delta` carries the stop reason beside the output count. */
interface MessagesStopEvent {
  delta: { stop_reason: string };
}

/** `message_start` carries the input counts and `message_delta` the output count. */
interface MessagesStartEvent {
  message: MessagesUsageEvent;
}

interface IndexedMessagesCallStartEvent extends MessagesCallStartEvent {
  type: 'content_block_start';
  index: number;
}

interface IndexedMessagesCallArgumentsEvent extends MessagesCallArgumentsEvent {
  type: 'content_block_delta';
  index: number;
}

interface IndexedMessagesBlockEndEvent extends MessagesBlockEndEvent {
  index: number;
}

type IndexedMessageCall =
  | IndexedMessagesCallStartEvent
  | IndexedMessagesCallArgumentsEvent
  | IndexedMessagesBlockEndEvent;

interface MessagesModelEvent {
  message: { model: string };
}

const isMessagesDelta = createIs<MessagesDeltaEvent>();
const isMessagesThinking = createIs<MessagesThinkingEvent>();
const isMessagesSignature = createIs<MessagesSignatureEvent>();
const isMessagesRedacted = createIs<MessagesRedactedEvent>();
const isMessagesCallStart = createIs<MessagesCallStartEvent>();
const isMessagesCallArguments = createIs<MessagesCallArgumentsEvent>();
const isMessagesBlockEnd = createIs<MessagesBlockEndEvent>();
const isIndexedMessageCall = createIs<IndexedMessageCall>();
const isMessagesUsage = createIs<MessagesUsageEvent>();
const isMessagesStop = createIs<MessagesStopEvent>();
const isMessagesStart = createIs<MessagesStartEvent>();
const isMessagesModel = createIs<MessagesModelEvent>();

export type {
  ChatCallEvent,
  ChatCounts,
  ChatFields,
  ChatRefusalEvent,
  ChatToolCallFragment,
  IndexedChatCallEvent,
  IndexedMessageCall,
  IndexedResponseCall,
  MessagesCallArgumentsEvent,
  MessagesCallStartEvent,
  MessagesUsage,
  ResponsesCounts,
  ResponsesFailure,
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
  isIndexedMessageCall,
  isIndexedResponseCall,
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
  isResponsesCallArguments,
  isResponsesCallEnd,
  isResponsesCallStart,
  isResponsesCompleted,
  isResponsesDelta,
  isResponsesEnd,
  isResponsesFailure,
  isResponsesModel,
  isResponsesReasoning,
  isResponsesReasoningDone,
  isResponsesRefusal,
};
