import { createIs } from 'typia';
import type { CostFields, TokenCount } from './usage.js';

/*
 * Responses stream frame shapes and their typia validators.
 *
 * These are the single source of truth for the gateway reader and the remote
 * model adapter. The gateway accepts the minimal shape each provider sends;
 * direct providers extend the same call frames with the index fields and
 * opening arguments they use.
 */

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
  item: { type: 'function_call'; call_id: string; name: string };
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

/**
 * Direct providers send the opening arguments on the item, and address
 * concurrent calls by `output_index`.
 */
type IndexedResponsesCallStartEvent = ResponsesCallStartEvent & {
  output_index: number;
  item: { arguments?: string };
};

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

export type { IndexedResponseCall, ResponsesCounts, ResponsesFailure };
export {
  isIndexedResponseCall,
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
