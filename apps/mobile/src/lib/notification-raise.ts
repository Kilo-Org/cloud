/**
 * The raise a needs-input notification presents, and whether the session still
 * waits on it.
 *
 * A notification names its raise by that raise's identity: the session row's
 * own status time (`cli_sessions_v2.status_updated_at`), which is the app's
 * raise id everywhere else (see `session-attention.ts`), plus a row that still
 * waits. An answer is sent only while the session waits on that raise. The
 * action's kind is not part of the identity: a payload posted without an
 * `attentionKind` offers both Approve and Reply for the one raise, so a tap on
 * the offered button of the other kind must still find that raise.
 *
 * A payload posted before the identity existed carries none. Nothing is
 * compared then, and the caller keeps its earlier behaviour.
 */
import { isNeedsInputAttentionKind } from '@kilocode/notifications';

import { sameRaise } from '@/lib/session-attention';
import { readTrpcErrorField } from '@/lib/trpc-error';

/** The stored status fields the comparison reads. */
export type SessionRaiseRow = {
  status?: string | null;
  status_updated_at?: string | null;
};

/** The status a raise of each action is presented as. */
function raiseStatusFor(action: 'approve' | 'reply'): string {
  return action === 'approve' ? 'permission' : 'question';
}

/**
 * True when the row waits on the raise the notification presents. A payload
 * that named no raise compares nothing and returns true.
 */
export function rowWaitsOnPresentedRaise(
  row: SessionRaiseRow,
  raiseId: string | undefined
): boolean {
  if (raiseId === undefined) {
    return true;
  }
  const waiting = isNeedsInputAttentionKind(row.status);
  return waiting && sameRaise(row.status_updated_at ?? null, raiseId);
}

/**
 * The presented raise's side of a session that holds no pending ask: `raised`
 * only while the row waits on the raise the notification presents; any other
 * raise, or a row that left the waiting statuses, is `moved`. The waiting check
 * stays here as well because a payload that names no raise compares nothing,
 * and a row outside the waiting statuses holds no raise to report as raised.
 */
function presentedRaiseState(
  row: SessionRaiseRow,
  raiseId: string | undefined
): 'raised' | 'moved' {
  if (!isNeedsInputAttentionKind(row.status)) {
    return 'moved';
  }
  return rowWaitsOnPresentedRaise(row, raiseId) ? 'raised' : 'moved';
}

/**
 * Whether a standing notification must be posted again because the raise it
 * presents changed: its kind, or the raise identity it carries. Both belong to
 * what the notification's own actions answer, so the post follows them.
 */
export function postedRaiseChanged(
  previous: { kind: string; raiseId: string | null },
  next: { kind: string; raiseId: string | null }
): boolean {
  return previous.kind !== next.kind || previous.raiseId !== next.raiseId;
}

/**
 * Read the presented raise's current server-side state at outcome time: the
 * session may wait on another raise by the time the tap runs, which is what
 * separates an ended raise from a gone one. A failed read proves neither way,
 * so it reports `unknown` and the caller keeps the actions.
 */
export async function readPresentedRaiseState(args: {
  getSession: (kiloSessionId: string) => Promise<SessionRaiseRow>;
  kiloSessionId: string;
  raiseId: string | undefined;
}): Promise<'raised' | 'moved' | 'unknown'> {
  try {
    return presentedRaiseState(await args.getSession(args.kiloSessionId), args.raiseId);
  } catch {
    return 'unknown';
  }
}
/**
 * The answer-time check: the request the live session holds is answered only
 * while the stored row waits on the raise the notification presents. The wait
 * can span a raise, so this read happens immediately before anything is sent.
 *
 * `answer` is the only outcome that sends. `retryable` keeps the actions when
 * the read proves neither way; `unavailable` names the presented raise in the
 * ack, which leaves any other raise with its own badge. A `NOT_FOUND` read
 * means the session is gone — the same terminal state the initial read treats
 * that code as — so it acks the presented raise and reports it gone rather than
 * keeping a tap that can never succeed.
 */
export async function presentedRaiseGate(args: {
  getSession: (kiloSessionId: string) => Promise<SessionRaiseRow>;
  kiloSessionId: string;
  action: 'approve' | 'reply';
  raiseId: string | undefined;
  ack: (kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void;
}): Promise<'answer' | 'retryable' | 'unavailable'> {
  if (args.raiseId === undefined) {
    return 'answer';
  }
  try {
    const row = await args.getSession(args.kiloSessionId);
    if (presentedRaiseState(row, args.raiseId) === 'raised') {
      return 'answer';
    }
  } catch (error) {
    if (readTrpcErrorField(error, 'code') !== 'NOT_FOUND') {
      return 'retryable';
    }
  }
  args.ack(args.kiloSessionId, raiseStatusFor(args.action), args.raiseId);
  return 'unavailable';
}

/**
 * No matching request reached the atoms. For a notification that names its
 * raise, still check the row so a stale or vanished raise ends as unavailable
 * instead of staying retryable. This never sends an answer.
 */
export async function unavailableWhenRaiseStale(args: {
  getSession: (kiloSessionId: string) => Promise<SessionRaiseRow>;
  kiloSessionId: string;
  action: 'approve' | 'reply';
  raiseId: string | undefined;
  ack: (kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void;
  isCurrent: () => boolean;
}): Promise<'unavailable' | 'retryable'> {
  if (args.raiseId === undefined) {
    return 'retryable';
  }
  const gate = await presentedRaiseGate({
    getSession: args.getSession,
    kiloSessionId: args.kiloSessionId,
    action: args.action,
    raiseId: args.raiseId,
    ack: args.ack,
  });
  if (!args.isCurrent()) {
    return 'retryable';
  }
  return gate === 'unavailable' ? 'unavailable' : 'retryable';
}
