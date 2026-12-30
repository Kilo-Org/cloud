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
import {
  type ActiveSessionType,
  type AgentStatus,
  type JotaiStore,
  type SessionActivity,
} from '@kilocode/cloud-agent-sdk';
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

export type SettleWaitManager = {
  atoms: RaiseWaitManager['atoms'] & {
    activity: Atom<SessionActivity>;
    sessionType: Atom<ActiveSessionType | null>;
    isReadOnly: Atom<boolean>;
    agentStatus: Atom<AgentStatus>;
  };
};

export type MissingRaiseWaitOutcome =
  | { kind: 'answered'; requestId: string }
  | { kind: 'retryable' }
  | { kind: 'aborted' }
  | { kind: 'expired' };

type PendingWaitResult =
  | { kind: 'found'; requestId: string }
  | { kind: 'timeout' }
  | { kind: 'aborted' };

export type ScheduleTimeout = (ms: number, onTimeout: () => void) => () => void;

function defaultScheduleTimeout(ms: number, onTimeout: () => void): () => void {
  const timer = setTimeout(onTimeout, ms);
  return () => {
    clearTimeout(timer);
  };
}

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

function subscribeUntil<T>(args: {
  subscribe: ((listener: () => void) => () => void)[];
  evaluate: () => T | null;
  onTimeout: () => T;
  timeoutMs: number;
  scheduleTimeout: ScheduleTimeout;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const state = { settled: false };
    const isSettled = (): boolean => state.settled;
    let cancelTimer: (() => void) | undefined = undefined;
    const unsubscribes: (() => void)[] = [];
    const finish = (result: T) => {
      if (isSettled()) {
        return;
      }
      state.settled = true;
      cancelTimer?.();
      for (const unsubscribe of unsubscribes.splice(0)) {
        unsubscribe();
      }
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (isSettled()) {
        return;
      }
      state.settled = true;
      cancelTimer?.();
      for (const unsubscribe of unsubscribes.splice(0)) {
        unsubscribe();
      }
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const check = (): boolean => {
      if (isSettled()) {
        return true;
      }
      try {
        const result = args.evaluate();
        if (result !== null) {
          finish(result);
          return true;
        }
      } catch (error) {
        fail(error);
        return true;
      }
      return false;
    };
    if (check()) {
      return;
    }
    for (const subscribe of args.subscribe) {
      unsubscribes.push(
        subscribe(() => {
          check();
        })
      );
    }
    if (check()) {
      return;
    }
    try {
      cancelTimer = args.scheduleTimeout(args.timeoutMs, () => {
        if (check()) {
          return;
        }
        try {
          finish(args.onTimeout());
        } catch (error) {
          fail(error);
        }
      });
    } catch (error) {
      fail(error);
      return;
    }
    if (isSettled()) {
      cancelTimer();
    }
  });
}

/**
 * Wait for the matching raise to reach the atoms the in-app card reads. The
 * wait subscribes to the matching atom (with an initial read and a
 * post-subscription recheck so a change between them cannot be missed) and
 * resolves on a bounded deadline timer instead of polling.
 *
 * The stale-row lookup is deferred to the caller: a cold session may still be
 * connecting, and probing the row early can block a request that arrives during
 * the read. Owner and sign-out changes wake the wait promptly through
 * `subscribeInvalidation`.
 */
export function waitForPendingRequestId(args: {
  store: JotaiStore;
  manager: RaiseWaitManager;
  action: 'approve' | 'reply';
  now: () => number;
  waitBudgetMs: number;
  isCurrent: () => boolean;
  subscribeInvalidation?: (listener: () => void) => () => void;
  scheduleTimeout?: ScheduleTimeout;
}): Promise<PendingWaitResult> {
  const { store, manager, action, now, waitBudgetMs, isCurrent } = args;
  const atom = action === 'approve' ? manager.atoms.activePermission : manager.atoms.activeQuestion;
  const deadlineMs = now() + waitBudgetMs;
  const subscribe: ((listener: () => void) => () => void)[] = [
    listener => store.sub(atom, listener),
  ];
  if (args.subscribeInvalidation) {
    subscribe.push(args.subscribeInvalidation);
  }
  return subscribeUntil<PendingWaitResult>({
    subscribe,
    evaluate: () => {
      if (!isCurrent()) {
        return { kind: 'aborted' };
      }
      const requestId = readPendingRequestId(store, manager, action);
      return requestId === null ? null : { kind: 'found', requestId };
    },
    onTimeout: () => ({ kind: 'timeout' }),
    timeoutMs: Math.max(0, deadlineMs - now()),
    scheduleTimeout: args.scheduleTimeout ?? defaultScheduleTimeout,
  });
}

/**
 * Whether the live transport opened and its snapshot landed, making its empty
 * raise atoms authoritative.
 */
export function liveSnapshotLanded(store: JotaiStore, manager: SettleWaitManager): boolean {
  return (
    !liveSnapshotImpossible(store, manager) &&
    store.get(manager.atoms.activity).type !== 'connecting'
  );
}

function liveSnapshotImpossible(store: JotaiStore, manager: SettleWaitManager): boolean {
  const sessionType = store.get(manager.atoms.sessionType);
  const agentStatus = store.get(manager.atoms.agentStatus).type;
  return (
    (sessionType !== 'remote' && sessionType !== 'cloud-agent') ||
    store.get(manager.atoms.isReadOnly) ||
    agentStatus === 'error' ||
    agentStatus === 'disconnected'
  );
}

/**
 * Watch the manager's atoms and invalidation changes through the settle window
 * so a raise that trails a snapshot replay is returned instead of misread gone.
 */
export function waitForMissingRaise(args: {
  store: JotaiStore;
  manager: SettleWaitManager;
  action: 'approve' | 'reply';
  missingRaiseSettleMs: number;
  subscribeInvalidation: (listener: () => void) => () => void;
  scheduleTimeout: ScheduleTimeout;
  isCurrent: () => boolean;
  onTimeout: () => MissingRaiseWaitOutcome;
}): Promise<MissingRaiseWaitOutcome> {
  const { store, manager, action, missingRaiseSettleMs, subscribeInvalidation, scheduleTimeout } =
    args;
  const anyRaisePending = () =>
    store.get(manager.atoms.activePermission) !== null ||
    store.get(manager.atoms.activeQuestion) !== null;
  const evaluate = (): MissingRaiseWaitOutcome | null => {
    if (!args.isCurrent()) {
      return { kind: 'aborted' };
    }
    const requestId = readPendingRequestId(store, manager, action);
    if (requestId !== null) {
      return { kind: 'answered', requestId };
    }
    if (anyRaisePending() || liveSnapshotImpossible(store, manager)) {
      return { kind: 'retryable' };
    }
    return null;
  };
  const { atoms } = manager;
  return subscribeUntil({
    subscribe: [
      listener => store.sub(atoms.activePermission, listener),
      listener => store.sub(atoms.activeQuestion, listener),
      listener => store.sub(atoms.activity, listener),
      listener => store.sub(atoms.sessionType, listener),
      listener => store.sub(atoms.isReadOnly, listener),
      listener => store.sub(atoms.agentStatus, listener),
      subscribeInvalidation,
    ],
    evaluate,
    onTimeout: args.onTimeout,
    timeoutMs: Math.max(0, missingRaiseSettleMs),
    scheduleTimeout,
  });
}
