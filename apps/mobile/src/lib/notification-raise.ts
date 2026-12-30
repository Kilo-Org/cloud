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
import { type Atom } from 'jotai';
import { type JotaiStore } from '@kilocode/cloud-agent-sdk';
import { isNeedsInputAttentionKind, type NeedsInputAttentionKind } from '@kilocode/notifications';

import { sameRaise } from '@/lib/session-attention';
import { readTrpcErrorField } from '@/lib/trpc-error';

/** The stored status fields the comparison reads. */
export type SessionRaiseRow = {
  status?: string | null;
  status_updated_at?: string | null;
};

/** The canonical attention status an Approve or Reply answers. */
export function attentionKindForAction(action: 'approve' | 'reply'): NeedsInputAttentionKind {
  return action === 'approve' ? 'permission' : 'question';
}

/**
 * True when the row waits on the raise the notification presents. A payload
 * that named no raise compares nothing and returns true.
 */
function rowWaitsOnPresentedRaise(row: SessionRaiseRow, raiseId: string | undefined): boolean {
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
 * separates an ended raise from a gone one. A `NOT_FOUND` read proves the
 * session gone; any other failed read proves neither way, so it reports
 * `unknown` and the caller keeps the actions.
 */
export async function readPresentedRaiseState(args: {
  getSession: (kiloSessionId: string) => Promise<SessionRaiseRow>;
  kiloSessionId: string;
  raiseId: string | undefined;
}): Promise<'raised' | 'moved' | 'unknown' | 'not_found'> {
  try {
    return presentedRaiseState(await args.getSession(args.kiloSessionId), args.raiseId);
  } catch (error) {
    return readTrpcErrorField(error, 'code') === 'NOT_FOUND' ? 'not_found' : 'unknown';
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
  args.ack(args.kiloSessionId, attentionKindForAction(args.action), args.raiseId);
  return 'unavailable';
}

/**
 * The manager surface the wait drives: only the two raise atoms it polls.
 */
type RaiseWaitManager = {
  atoms: {
    activePermission: Atom<{ requestId: string } | null>;
    activeQuestion: Atom<{ requestId: string } | null>;
  };
};

type PendingWaitResult =
  | { kind: 'found'; requestId: string }
  | { kind: 'timeout' }
  | { kind: 'stale' }
  | { kind: 'aborted' };

/**
 * Read the request id of the pending raise that matches `action`, or null when
 * the manager's atoms hold no matching raise yet.
 */
export function readPendingRequestId(
  store: JotaiStore,
  manager: RaiseWaitManager,
  action: 'approve' | 'reply'
): string | null {
  const atom = action === 'approve' ? manager.atoms.activePermission : manager.atoms.activeQuestion;
  return store.get(atom)?.requestId ?? null;
}

/**
 * Wait for the matching raise to reach the atoms the in-app card reads. Polling
 * (rather than an atom subscription) keeps the whole wait on the injectable
 * clock, so tests settle deterministically. After one poll interval with no
 * matching raise, `checkStale` probes the row once in the background so a
 * stale tap returns unavailable promptly while local atom reads keep polling.
 * The probe is side-effect free and may settle after the wait ends; its result
 * is only consumed while this wait is still running.
 */
export async function waitForPendingRequestId(args: {
  store: JotaiStore;
  manager: RaiseWaitManager;
  action: 'approve' | 'reply';
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  waitBudgetMs: number;
  pollIntervalMs: number;
  isCurrent: () => boolean;
  checkStale: () => Promise<boolean>;
}): Promise<PendingWaitResult> {
  const { store, manager, action, now, sleep, waitBudgetMs, pollIntervalMs, isCurrent } = args;
  const deadlineMs = now() + waitBudgetMs;
  let probed = false;
  let wasPolled = false;
  type ProbeState =
    | { status: 'idle' }
    | { status: 'pending'; promise: Promise<boolean> }
    | { status: 'done'; stale: boolean };
  type ProbeHolder = { state: ProbeState };
  const probe: ProbeHolder = { state: { status: 'idle' } };
  const readProbeState = (): ProbeState => probe.state;
  const swallowRejection = async (promise: Promise<void>): Promise<void> => {
    try {
      await promise;
    } catch {
      // An abandoned poll tick may fail after the wait already returned.
    }
  };
  const runProbe = async (): Promise<boolean> => {
    try {
      const stale = await args.checkStale();
      probe.state = { status: 'done', stale };
      return stale;
    } catch {
      probe.state = { status: 'done', stale: false };
      return false;
    }
  };
  const raceProbe = (
    pendingProbe: Promise<boolean>,
    sleepPromise: Promise<void>
  ): Promise<'sleep' | 'stale' | 'current'> => {
    const sleepWon = (async () => {
      await sleepPromise;
      return 'sleep' as const;
    })();
    const probeWon = (async () =>
      (await pendingProbe) ? ('stale' as const) : ('current' as const))();
    return Promise.race([sleepWon, probeWon]);
  };
  for (;;) {
    if (!isCurrent()) {
      return { kind: 'aborted' };
    }
    const requestId = readPendingRequestId(store, manager, action);
    if (requestId !== null) {
      return { kind: 'found', requestId };
    }
    if (wasPolled && !probed) {
      probed = true;
      probe.state = { status: 'pending', promise: runProbe() };
    }
    const probeState = readProbeState();
    if (probeState.status === 'done' && probeState.stale) {
      return { kind: 'stale' };
    }
    if (now() >= deadlineMs) {
      return { kind: 'timeout' };
    }
    // eslint-disable-next-line no-await-in-loop -- bounded poll cadence
    const sleepPromise = sleep(pollIntervalMs);
    if (probeState.status === 'pending') {
      // eslint-disable-next-line no-await-in-loop -- race the one stale probe against the poll tick
      const winner = await raceProbe(probeState.promise, sleepPromise);
      if (winner === 'stale') {
        if (!isCurrent()) {
          void swallowRejection(sleepPromise);
          return { kind: 'aborted' };
        }
        void swallowRejection(sleepPromise);
        return { kind: 'stale' };
      }
      if (winner === 'current') {
        if (!isCurrent()) {
          void swallowRejection(sleepPromise);
          return { kind: 'aborted' };
        }
        // The probe found the raise still current; keep the poll cadence.
        // eslint-disable-next-line no-await-in-loop -- bounded poll cadence
        await sleepPromise;
      }
    } else {
      // eslint-disable-next-line no-await-in-loop -- bounded poll cadence
      await sleepPromise;
    }
    if (!isCurrent()) {
      return { kind: 'aborted' };
    }
    wasPolled = true;
  }
}

/**
 * Whether an empty atom wait has proved the presented raise gone. A payload
 * that named no raise has no identity to check, so the wait keeps its budget.
 */
export function presentedRaiseStaleChecker(args: {
  getSession: (kiloSessionId: string) => Promise<SessionRaiseRow>;
  kiloSessionId: string;
  action: 'approve' | 'reply';
  raiseId: string | undefined;
  ack: (kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void;
}): () => Promise<boolean> {
  return async () => {
    if (args.raiseId === undefined) {
      return false;
    }
    // The background probe must be side-effect free: a losing probe can settle
    // after the interaction moved on, so the caller acknowledges the raise only
    // when this stale result is consumed under the current auth fence.
    return (
      (await presentedRaiseGate({
        getSession: args.getSession,
        kiloSessionId: args.kiloSessionId,
        action: args.action,
        raiseId: args.raiseId,
        ack: () => undefined,
      })) === 'unavailable'
    );
  };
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
