import { type MessageDeliveryState, type StoredMessage } from '@kilocode/cloud-agent-sdk';

import { type MessageFailure, selectMessageFailure } from './message-failure-state';
import { firstHumanText } from './part-types';
import { type SessionTranscriptItem, transcriptRendersMessage } from './session-transcript';

type MissingCanceledMessage = {
  id: string;
  message: StoredMessage;
  boundary: number;
};

export function restoreCanceledQueuedMessages(
  messages: StoredMessage[],
  canceled: ReadonlyMap<string, StoredMessage>
): StoredMessage[] {
  if (canceled.size === 0) {
    return messages;
  }

  const missingById = new Map<string, MissingCanceledMessage>();
  for (const message of canceled.values()) {
    const id = message.info.id;
    if (!missingById.has(id)) {
      missingById.set(id, { id, message, boundary: -1 });
    }
  }
  if (missingById.size === 0) {
    return messages;
  }

  for (const message of messages) {
    missingById.delete(message.info.id);
  }
  if (missingById.size === 0) {
    return messages;
  }

  const missing = [...missingById.values()].sort((a, b) => {
    if (a.id < b.id) {
      return -1;
    }
    if (a.id > b.id) {
      return 1;
    }
    return 0;
  });
  let firstByOrder = 0;
  for (const [index, candidate] of messages.entries()) {
    const candidateId = candidate.info.id;
    while (firstByOrder < missing.length) {
      const entry = missing[firstByOrder];
      if (entry === undefined || entry.id >= candidateId) {
        break;
      }
      if (entry.boundary === -1) {
        entry.boundary = index;
      }
      firstByOrder += 1;
    }
    if (candidate.info.role === 'assistant') {
      const parent = missingById.get(candidate.info.parentID);
      if (parent?.boundary === -1 && parent.message.info.sessionID === candidate.info.sessionID) {
        parent.boundary = index;
      }
    }
  }
  for (const entry of missing) {
    if (entry.boundary === -1) {
      entry.boundary = messages.length;
    }
  }

  const byBoundary = new Map<number, StoredMessage[]>();
  for (const entry of missing) {
    const bucket = byBoundary.get(entry.boundary);
    if (bucket === undefined) {
      byBoundary.set(entry.boundary, [entry.message]);
    } else {
      bucket.push(entry.message);
    }
  }

  const result: StoredMessage[] = [];
  for (const [index, message] of messages.entries()) {
    const before = byBoundary.get(index);
    if (before !== undefined) {
      result.push(...before);
    }
    result.push(message);
  }
  const trailing = byBoundary.get(messages.length);
  if (trailing !== undefined) {
    result.push(...trailing);
  }
  return result;
}

/**
 * Counts pending messages that are still in flight. A terminal delivery
 * failure must not count: after `status === 'failed'` the working spinner and
 * wake lock would otherwise stay on forever.
 */
export function countInFlightMessages(
  pendingMessages: ReadonlyMap<string, MessageDeliveryState>
): number {
  let count = 0;
  for (const state of pendingMessages.values()) {
    if (state.status !== 'failed') {
      count += 1;
    }
  }
  return count;
}

/**
 * Re-sends a superseded turn as a new one, then records every row the retry
 * replaces as resolved once the re-send is accepted, so they stop showing
 * (`.specs/cloud-agent-session.md`, Errors 3: a message that will never be
 * delivered shows as failed and MUST stop showing after a successful retry).
 * The replaced message ids are final on the server and are never re-admitted,
 * so the re-send materialises its own row with its own delivery state; a
 * replaced row keeps only its content — a client-materialised row that existed
 * for its failure alone stops showing — and a re-send that fails again keeps
 * its own footer.
 *
 * A retry of a failed user row replaces that row alone. A retry of a failed
 * assistant response also replaces the user row whose prompt it re-sends: the
 * re-send is a new user turn with the same text, so leaving the original
 * would render the prompt twice, and the failed response row is superseded by
 * the retried turn's own.
 *
 * A rejected re-send leaves the original rows alone: nothing was delivered, so
 * the failure is still the truth, and the manager has already surfaced it
 * through its own toast. The rejection is swallowed here so the caller's
 * `void`ed promise never rejects.
 */
export async function retryFailedMessage(input: {
  replacedMessageIds: readonly string[];
  send: () => Promise<void>;
  clearFailedMessage: (messageId: string) => void;
}): Promise<void> {
  try {
    await input.send();
  } catch {
    return;
  }
  for (const messageId of input.replacedMessageIds) {
    input.clearFailedMessage(messageId);
  }
}

/**
 * The rows a Retry tap replaces, and the prompt to re-send. A user delivery
 * failure re-sends the row's own first human-authored text part and replaces
 * that row; an assistant failure re-sends the text of the user row it answers
 * and replaces the failed response plus, when the re-send reproduces it
 * exactly, that user row. Returns null when no prompt can be identified or
 * resolved, which suppresses Retry.
 */
export type RetryTarget = {
  prompt: string;
  /** The failed row first, then the user row when the re-send reproduces it. */
  replacedMessageIds: readonly string[];
};

/** A transcript list or a pre-indexed lookup of it keyed by message id. */
export type MessageLookup = readonly StoredMessage[] | ReadonlyMap<string, StoredMessage>;

/**
 * Indexes messages by id for O(1) parent lookups. Duplicate ids keep the first
 * occurrence, matching `Array.prototype.find`.
 */
export function indexMessagesById(
  messages: readonly StoredMessage[]
): ReadonlyMap<string, StoredMessage> {
  const byId = new Map<string, StoredMessage>();
  for (const message of messages) {
    if (!byId.has(message.info.id)) {
      byId.set(message.info.id, message);
    }
  }
  return byId;
}

export function resolveRetryTarget(
  message: StoredMessage,
  messages: MessageLookup
): RetryTarget | null {
  if (message.info.role === 'user') {
    const text = firstHumanText(message.parts);
    return text === '' ? null : { prompt: text, replacedMessageIds: [message.info.id] };
  }
  const promptRow = repliedToUserRow(message, messages);
  if (promptRow === null) {
    return null;
  }
  const prompt = firstHumanText(promptRow.parts);
  if (prompt === '') {
    return null;
  }
  // The re-send is the prompt text alone. Hiding a user row that carries more
  // than that (an attachment, a second text part) would drop content the retry
  // never sends, with no other surface left to show it, so the row stays and
  // only the failed response is replaced.
  return {
    prompt,
    replacedMessageIds: carriesOnlyPromptText(promptRow, prompt)
      ? [message.info.id, promptRow.info.id]
      : [message.info.id],
  };
}

function isMessageMap(messages: MessageLookup): messages is ReadonlyMap<string, StoredMessage> {
  return !Array.isArray(messages);
}

/**
 * The user row an assistant message answers: its `parentID`, which is the
 * authoritative link (`AssistantMessage.parentID`), not merely the nearest
 * preceding user row. Order alone can pair a failed response with another
 * prompt: a session can materialise a second user row before the first turn's
 * assistant row exists. A parent that is not a loaded user row (an older page,
 * or data without the link) has no prompt this tap can re-send, so Retry is
 * suppressed rather than re-sending an unrelated row.
 */
function repliedToUserRow(message: StoredMessage, messages: MessageLookup): StoredMessage | null {
  if (message.info.role !== 'assistant') {
    return null;
  }
  const parentId = message.info.parentID;
  const parent = isMessageMap(messages)
    ? messages.get(parentId)
    : messages.find(candidate => candidate.info.id === parentId);
  return parent?.info.role === 'user' ? parent : null;
}

/**
 * Whether a user row renders nothing but the prompt text a retry re-sends: one
 * text part and no other part whose content the re-send would omit.
 */
function carriesOnlyPromptText(message: StoredMessage, prompt: string): boolean {
  const [part, ...rest] = message.parts;
  return rest.length === 0 && part?.type === 'text' && part.text === prompt;
}

/**
 * The text a Retry tap re-sends, or null when Retry is not available for this
 * row. The transcript uses it as the availability gate; the tap itself reads
 * the full target from `resolveRetryTarget`.
 */
export function resolveRetryPrompt(message: StoredMessage, messages: MessageLookup): string | null {
  return resolveRetryTarget(message, messages)?.prompt ?? null;
}

type LastVisibleFailureInput = {
  /** The rendered list, in order. Its last entry the transcript renders owns
   * the row above the footer. */
  displayedMessages: readonly StoredMessage[];
  /** The full list or its id index, for the retry prompt's parent lookup. */
  messages: MessageLookup;
  pendingMessages: ReadonlyMap<string, MessageDeliveryState>;
  /** Canceled rows kept locally, keyed by message id. */
  canceledQueuedMessages: ReadonlyMap<string, StoredMessage>;
  /** The same transcript rule the screen merged the rows with, so the walk
   * below cannot count a row that was dropped from the list. */
  dropUnrenderableUserRows?: boolean;
};

/**
 * The failure footer the transcript's last message row renders, or `null` when
 * that row renders none. The fixed footer's status indicator uses this to tell
 * a failure the row already states (which it must not repeat) from a
 * session-level error the row does not carry (which only the footer can show).
 *
 * Mirrors MessageBubble's own gate: a footer needs a failure and a wired
 * action. Copy to composer is always wired on a delivery failure, so only an
 * assistant failure can be left without one (no preceding user row).
 */
export function lastVisibleMessageFailure({
  displayedMessages,
  messages,
  pendingMessages,
  canceledQueuedMessages,
  dropUnrenderableUserRows,
}: LastVisibleFailureInput): MessageFailure | null {
  // Only a rendered row can own the failure statement. Contentless assistant
  // errors render their failure footer; other invisible messages are skipped.
  // Walk back to the last row `mergeSessionTranscript` actually renders: reading
  // `displayedMessages.at(-1)` let a dropped failure suppress the footer's own
  // line and leave the failure with no surface at all.
  const last = lastRenderedMessage(displayedMessages, pendingMessages, dropUnrenderableUserRows);
  if (last === undefined) {
    return null;
  }
  const deliveryState =
    last.info.role === 'user' && !canceledQueuedMessages.has(last.info.id)
      ? pendingMessages.get(last.info.id)
      : undefined;
  const failure = selectMessageFailure({ deliveryState, info: last.info });
  if (failure === null || failure.kind === 'delivery') {
    return failure;
  }
  // An assistant row needs an action wired for its footer to render. A credits
  // refusal carries its own (Add credits), so it states the failure even where
  // a re-send has no prompt to retry.
  return failure.canAddCredits || resolveRetryPrompt(last, messages) !== null ? failure : null;
}

/**
 * The prompt a stored transcript ends on with nothing answering it, or `null`
 * when anything follows it.
 *
 * The stored rows decide first: only a user row can end this way, so an
 * assistant row that renders nothing — a reasoning-only answer, or one whose
 * parts are hidden — still counts as a recorded response and suppresses the
 * note. A delivery state on that row already states itself through the queued
 * badge or the failure footer, so it suppresses the note too.
 *
 * The merged transcript then has the last word on what sits below the prompt: a
 * preparation group triggered by it states the turn's own failure, and a prompt
 * the read-only transcript drops as unrenderable has no row to attach a note to.
 * A failed group the prompt's own row draws is not in the transcript, so the
 * caller drops that prompt itself.
 *
 * Only a read-only session's record can be read this way. A stored user row
 * carries no delivery state, so the record cannot say whether the turn failed to
 * send or the agent answered and the answer was never stored. It can say that no
 * reply follows the prompt. A live session's prompt at the end is simply in
 * flight, and its own delivery states say what happened to it.
 */
export function unansweredPromptMessageId(
  messages: readonly StoredMessage[],
  transcript: readonly SessionTranscriptItem[],
  deliveryStates: ReadonlyMap<string, MessageDeliveryState>
): string | null {
  const lastMessage = messages.at(-1);
  if (lastMessage?.info.role !== 'user' || deliveryStates.has(lastMessage.info.id)) {
    return null;
  }
  const lastItem = transcript.at(-1);
  return lastItem?.type === 'message' && lastItem.message.info.id === lastMessage.info.id
    ? lastMessage.info.id
    : null;
}

/**
 * The last message `mergeSessionTranscript` renders, or `undefined` when it
 * renders none. A dropped message is invisible, so the row above the footer is
 * the one before it.
 */
function lastRenderedMessage(
  displayedMessages: readonly StoredMessage[],
  pendingMessages: ReadonlyMap<string, MessageDeliveryState>,
  dropUnrenderableUserRows: boolean | undefined
): StoredMessage | undefined {
  for (let i = displayedMessages.length - 1; i >= 0; i -= 1) {
    const message = displayedMessages[i];
    if (
      message !== undefined &&
      transcriptRendersMessage(message, pendingMessages, dropUnrenderableUserRows)
    ) {
      return message;
    }
  }
  return undefined;
}
