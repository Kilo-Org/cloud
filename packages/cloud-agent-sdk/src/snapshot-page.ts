import type { ChatEvent, ChatEventVersion } from './normalizer';
import type { PreparationAttempt } from './preparation-step';
import { messageUpdatedDataSchema } from './schemas';
import type {
  KiloSessionId,
  KiloSdkMessageHistory,
  KiloSdkMessageHistoryPage,
  SessionGoal,
  SessionInfo,
  SessionSnapshot,
  SessionSnapshotPage,
  SessionSnapshotPageOutcome,
} from './types';
import { partSettledAt } from './part-utils';
import type { TransportSink } from './transport';

export type SessionSnapshotFailureKind = Exclude<SessionSnapshotPageOutcome['kind'], 'success'>;

/**
 * Whether a typed session-history read failure can be recovered by retrying.
 * Keyed exhaustively by the failure kind so a new kind must be classified
 * before it typechecks.
 */
const SESSION_SNAPSHOT_FAILURE_RETRYABILITY = {
  retryable_failure: true,
  too_large: false,
  invalid_data: false,
} as const satisfies Record<SessionSnapshotFailureKind, boolean>;

export function isRetryableSessionSnapshotFailure(
  kind: SessionSnapshotFailureKind
): kind is 'retryable_failure' {
  return SESSION_SNAPSHOT_FAILURE_RETRYABILITY[kind];
}

/**
 * Callers that still read the whole transcript in one call hand back a
 * `SessionSnapshot`; the replay path only understands pages, so present the
 * bounded-read shape with no older items behind it.
 */
export function snapshotPageFromSnapshot(snapshot: SessionSnapshot): SessionSnapshotPage {
  return {
    info: snapshot.info,
    messages: snapshot.messages,
    nextCursor: null,
    omittedItemCount: 0,
  };
}

/**
 * Emit a stored transcript's messages in render order. A settled tool part
 * carries the `time.end` its lifecycle merge orders it by; nothing else
 * carries an event time.
 *
 * Replay is the counterpart of the per-event boundary: the transports hand a
 * stored page straight to the sink, so no event schema runs on it. Each row is
 * therefore checked against the same message contract the live wire uses, and a
 * row the transcript cannot describe — no readable `time` for its timestamp and
 * streaming state, no `role` for its branch — is skipped together with its
 * parts instead of being handed to readers. One bad row must not cost the rest
 * of the page.
 */
export function replayStoredMessages(
  messages: SessionSnapshot['messages'],
  emit: (event: ChatEvent) => void,
  version?: ChatEventVersion
): string[] {
  // The ids of the rows this replay actually emitted, so a caller that has to
  // name the page's rows later — retained-history bookkeeping, for one — reads
  // the same rows the replay accepted. Re-deriving them with a second
  // predicate would read the rows the check above skips.
  const emittedMessageIds: string[] = [];
  for (const msg of messages) {
    if (!messageUpdatedDataSchema.safeParse({ info: msg.info }).success) continue;
    emittedMessageIds.push(msg.info.id);
    emit({ type: 'message.updated', info: msg.info, ...(version ? { version } : {}) });

    for (const part of msg.parts) {
      const settledAt = partSettledAt(part);
      emit({
        type: 'message.part.updated',
        part,
        ...(version ? { version } : {}),
        ...(settledAt === undefined ? {} : { time: settledAt }),
      });
    }
  }
  return emittedMessageIds;
}

export function replaySnapshotPage(
  sink: TransportSink,
  page: SessionSnapshotPage,
  version?: ChatEventVersion
): void {
  const replay = () => {
    sink.onServiceEvent({ type: 'session.created', info: page.info });

    replayStoredMessages(page.messages, event => sink.onChatEvent(event), version);
  };
  if (sink.batch) sink.batch(replay);
  else replay();
}

export function replaySnapshot(sink: TransportSink, snapshot: SessionSnapshot): void {
  replaySnapshotPage(sink, snapshotPageFromSnapshot(snapshot));
}

/**
 * The one message for a session-history read that can be retried. Both the
 * `retryable_failure` outcome and a rejected read that carries no message of
 * its own report it.
 */
export const SESSION_HISTORY_UNAVAILABLE_MESSAGE = 'Session history temporarily unavailable';

/**
 * One session-history read failure: the machine kind decides retry versus
 * terminal, and `message` is the human-readable identity of the failure.
 */
export type SessionSnapshotFailure = {
  kind: SessionSnapshotFailureKind;
  message: string;
};

/**
 * Whether a read result is already one of the typed history failures. A hook
 * can hand back a typed failure instead of a page; such a value must reach the
 * retry and terminal classification unchanged, not as a shape failure.
 */
export function isSessionSnapshotFailure(value: unknown): value is SessionSnapshotFailure {
  if (typeof value !== 'object' || value === null) return false;
  if (!('kind' in value) || !('message' in value)) return false;
  const { kind, message } = value;
  return (
    typeof message === 'string' &&
    (kind === 'retryable_failure' || kind === 'too_large' || kind === 'invalid_data')
  );
}

/**
 * The `cliSessionsV2.getSessionMessagesPage` payload a client received: the
 * bounded history plus the session metadata and stream state returned beside
 * it. Older servers omit the optional fields, so every one is read structurally.
 */
export type SessionMessagesPageResult = {
  kiloSessionId: string;
  history: KiloSdkMessageHistory | null;
  sessionGoal?: SessionGoal | null;
  watermarkEventId?: number | null;
  preparationAttempts?: readonly PreparationAttempt[] | null;
};

function isHistoryPage(history: KiloSdkMessageHistory): history is KiloSdkMessageHistoryPage {
  return 'messages' in history && Array.isArray(history.messages);
}

/**
 * Map the server's messages page payload into the SDK's snapshot-page outcome.
 * This is the one mapping all clients use, so fields added to the server page
 * (goal, watermark, preparation rows) cannot drift between mobile, web, and
 * the extension.
 *
 * Typed history failures pass through verbatim. `pinSessionId` rewrites the
 * page and replay row session ids to the requested session, for clients whose
 * transcript filter matches on the requested id.
 */
export function sessionSnapshotPageOutcomeFromMessagesPage(
  result: SessionMessagesPageResult,
  options: { pinSessionId?: KiloSessionId } = {}
): SessionSnapshotPageOutcome {
  const { pinSessionId } = options;
  const history = result.history;
  if (history !== null && !isHistoryPage(history)) {
    return history;
  }

  const info: SessionInfo = {
    id: result.kiloSessionId,
    ...(result.sessionGoal ? { goal: result.sessionGoal } : {}),
  };
  const preparationAttempts = Array.isArray(result.preparationAttempts)
    ? result.preparationAttempts
    : [];
  const pageExtras = {
    ...(result.watermarkEventId != null ? { watermarkEventId: result.watermarkEventId } : {}),
    ...(preparationAttempts.length > 0 ? { preparationAttempts } : {}),
  };
  const page: SessionSnapshotPage & { kind: 'success' } =
    history === null
      ? {
          kind: 'success',
          info,
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
          ...pageExtras,
        }
      : {
          kind: 'success',
          info,
          messages: history.messages as SessionSnapshotPage['messages'],
          nextCursor: history.nextCursor,
          omittedItemCount: history.omittedItemCount,
          ...pageExtras,
        };

  if (pinSessionId === undefined) return page;
  return {
    ...page,
    info: { ...page.info, id: pinSessionId },
    messages: page.messages.map(message => ({
      info: { ...message.info, sessionID: pinSessionId },
      parts: message.parts.map(part => ({ ...part, sessionID: pinSessionId })),
    })),
  };
}

export function sessionSnapshotFailureMessage(
  kind: SessionSnapshotFailureKind
): SessionSnapshotFailure {
  switch (kind) {
    case 'retryable_failure':
      return { kind, message: SESSION_HISTORY_UNAVAILABLE_MESSAGE };
    case 'too_large':
      return { kind, message: 'Session history too large to load' };
    case 'invalid_data':
      return { kind, message: 'Session history is unavailable' };
  }
}
