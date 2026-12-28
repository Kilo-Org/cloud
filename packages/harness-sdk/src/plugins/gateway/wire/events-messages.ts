import { createIs } from 'typia';
import type { CostFields, TokenCount } from './usage.js';

/*
 * Messages stream frame shapes and their typia validators.
 *
 * These are the single source of truth for the gateway reader and the remote
 * model adapter. The gateway accepts the minimal shape each provider sends;
 * direct providers extend the same call frames with the index fields and
 * opening input they use.
 */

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

/**
 * Direct providers send the opening input on the block and address concurrent
 * calls by `index`.
 */
type IndexedMessagesCallStartEvent = MessagesCallStartEvent & {
  type: 'content_block_start';
  index: number;
  content_block: { input?: Record<string, unknown> };
};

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
  IndexedMessageCall,
  MessagesCallArgumentsEvent,
  MessagesCallStartEvent,
  MessagesUsage,
};
export {
  isIndexedMessageCall,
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
};
