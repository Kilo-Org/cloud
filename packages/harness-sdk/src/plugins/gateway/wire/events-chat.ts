import { createIs, type tags } from 'typia';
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
 * The ordinary non-empty token frame is checked first with the smallest shape;
 * the other frame shapes are checked in one combined pass when that does not
 * match. Null-valued and other unusual frames fall back to the individual
 * checks below, which keep the provider tolerances exact.
 */
interface ChatTokenFrame {
  model?: string;
  choices: {
    delta: {
      content: string & tags.MinLength<1>;
    };
    finish_reason?: string;
  }[];
  usage?: ChatCounts;
}

interface ChatOtherFrame {
  model?: string;
  choices: {
    delta: {
      content?: '' | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      refusal?: string | null;
      tool_calls?: ChatToolCallFragment[];
    };
    finish_reason?: string | null;
  }[];
  usage?: ChatCounts;
}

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
  usage?: ChatCounts;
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
const isChatTokenFrame = createIs<ChatTokenFrame>();
const isChatOtherFrame = createIs<ChatOtherFrame>();
const isChatFrame = (input: unknown): input is ChatFrame =>
  isChatTokenFrame(input) || isChatOtherFrame(input);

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
