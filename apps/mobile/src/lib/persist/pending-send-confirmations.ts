import { type PendingSendConfirmation } from '@kilocode/cloud-agent-sdk';
import { z } from 'zod';

import {
  type BoundedSessionStoreConfig,
  readBoundedSessionList,
  updateBoundedSessionList,
} from '@/lib/persist/bounded-session-store';

/**
 * Bounded, per-user memory of message ids the client sent but the server did not
 * confirm yet, keyed by session. The SDK records one when a send fails without a
 * confirmed outcome: the transport reported an error, but the server may have
 * accepted the message before the response was lost. The confirmed row then
 * arrives on a later open, and the text the route restored is a duplicate of the
 * message that did arrive.
 *
 * The record must outlive the route that sent the message — that route's session
 * manager is destroyed when the reader leaves the session, while the restored
 * draft survives in the durable drafts store. So the read happens on every
 * session open, and the SDK retires the entry once the row is confirmed.
 *
 * Scope and retirement reuse the read cache: the blob lives in
 * `readCacheScope(userId)`, so sign-out's `cache:<userId>:` prefix clear
 * removes it and a `SCHEMA_VERSION` bump retires it without extra cleanup. The
 * item key is `pending-send:<sessionId>`.
 *
 * Every failure is swallowed: this only decides whether a restored draft is a
 * duplicate, so an unreadable or unwritable entry must never affect the open,
 * the send, or the composer.
 */

/** At most this many pending ids per session; the oldest are evicted. */
export const PENDING_SEND_MAX_IDS = 20;

/**
 * At most this many sessions keep a pending send per user. Like the transcript
 * cache, the scope is otherwise cleared only on sign-out, so without a cap a
 * long-lived install would accumulate one entry per session that ever failed a
 * send.
 */
const PENDING_SEND_MAX_SESSIONS = 20;

// `text` admits an empty string: a send may carry attachments only, and one
// such entry must not make every other entry in the list unreadable.
const pendingSendStore: BoundedSessionStoreConfig<PendingSendConfirmation> = {
  keyPrefix: 'pending-send:',
  maxIds: PENDING_SEND_MAX_IDS,
  maxSessions: PENDING_SEND_MAX_SESSIONS,
  schema: z.array(z.object({ messageId: z.string().min(1), text: z.string() })),
};

/** Reads the pending sends for a session; `[]` on any miss. */
export function readPendingSendConfirmations(
  userId: string,
  sessionId: string
): Promise<readonly PendingSendConfirmation[]> {
  return readBoundedSessionList(pendingSendStore, userId, sessionId);
}

/**
 * Identity a pending send is written under. `userId` scopes the entry;
 * `authEpoch` is captured when the owning session manager is created, so the
 * write is refused once a sign-out/sign-in moves it.
 */
export type PendingSendOwner = {
  userId: string;
  authEpoch: number;
};

type PendingWrite = {
  owner: PendingSendOwner;
  sessionId: string;
  messageId: string;
  update: (existing: readonly PendingSendConfirmation[]) => readonly PendingSendConfirmation[];
};

async function writePending({ owner, sessionId, messageId, update }: PendingWrite): Promise<void> {
  await updateBoundedSessionList(pendingSendStore, { owner, sessionId, messageId, update });
}

/** Records one send whose outcome the server has not confirmed. Never throws. */
export async function persistPendingSendConfirmation(input: {
  owner: PendingSendOwner;
  sessionId: string;
  messageId: string;
  text: string;
}): Promise<void> {
  const { messageId, text } = input;
  // A send that carried no text restores nothing into the composer, so there is
  // no duplicate to withdraw later.
  if (text === '') {
    return;
  }
  await writePending({
    ...input,
    update: existing =>
      existing.some(entry => entry.messageId === messageId)
        ? existing
        : [...existing, { messageId, text }],
  });
}

/** Retires a pending send once its confirmed row arrived. Never throws. */
export async function clearPendingSendConfirmation(input: {
  owner: PendingSendOwner;
  sessionId: string;
  messageId: string;
}): Promise<void> {
  const { messageId } = input;
  await writePending({
    ...input,
    update: existing =>
      existing.some(entry => entry.messageId === messageId)
        ? existing.filter(entry => entry.messageId !== messageId)
        : existing,
  });
}
