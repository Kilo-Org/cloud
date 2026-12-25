/**
 * Headless entry point for the notification Approve and Reply actions.
 *
 * The owner request is that a needs-input notification is answered without
 * opening the app. This module is the one place that does the work: it builds
 * the same mobile session manager `session-provider.tsx` builds, without
 * React, switches to the notified session, waits for the same
 * `activePermission` / `activeQuestion` atoms the in-app blocking card reads,
 * and then calls the same `respondToPermission` / `answerQuestion` methods
 * `use-interaction-handlers` calls. Approval is never re-implemented here.
 * A terminal outcome acks session attention exactly as the in-app control
 * does — the answered raise (`ok`) and the raise proven to be gone
 * (`unavailable`) both stop showing as waiting — and the manager is destroyed
 * on every path.
 *
 * The notification names the raise it presents (`raiseId`, the waiting row's
 * own status time). An action answers that raise, and the answer is sent only
 * while the session waits on it. A payload posted before the field existed
 * carries no identity and keeps the earlier path, including the initial session
 * read that supplies its organization scope and ack identity. With a raise id
 * that initial read is skipped: the manager resolves its own organization
 * scope, and the raise is checked just before answering (or when no request
 * reaches the session), so a stale notification opens the session before it is
 * reported unavailable and nothing is sent.
 *
 * Outcomes:
 * - `ok` — the matching raise was answered and acked; or an approve found the
 *   live session authoritatively free of the ask while the session's status
 *   still reads needs-input: the raise is still raised server-side but has
 *   nothing left to forward it to, so the user's approve ends it (the raise
 *   the notification offered was approved; the ack stops it showing as
 *   waiting).
 * - `retryable` — a transport / tRPC failure, or nothing was sent because the
 *   raise had not reached the atoms yet (a pending raise of the other kind, a
 *   reply whose still-raised session holds no question, a wait budget that
 *   expired before a live transport opened, a session that resolved read-only,
 *   or an outcome-time status read that failed): the raise may still be live,
 *   so the caller keeps the actions and the user can tap again.
 * - `empty` — nothing was sent because the reply carried no visible
 *   characters. The raise is untouched, so the caller keeps the actions
 *   without restoring the break-through: a non-answer must not interrupt.
 * - `locked` — App Lock is enabled, so nothing was answered or sent here: the
 *   caller keeps the actions and guides the user to open the app and unlock.
 * - `unavailable` — the session read returned `NOT_FOUND`; the session does
 *   not wait on the raise the notification presented; or a live transport opened,
 *   replayed its snapshot, and reported no raise of either kind while the
 *   session's status has moved on: the raise is authoritatively gone (answered
 *   elsewhere), so another tap can never succeed and the caller drops the
 *   actions. Absence only counts once the live snapshot is proven to
 *   have landed (see `liveSnapshotLanded`); a budget that expires while the
 *   transport is still `connecting`, or on a session that resolved `read-only`
 *   or never opened its socket, proves nothing — with the app closed, a cold
 *   headless start (ticket mint, connect, snapshot replay) can exceed the
 *   budget while the raise is still live — so those stay retryable.
 */

import { type Atom, createStore } from 'jotai';
import {
  type ActiveSessionType,
  type AgentStatus,
  type JotaiStore,
  type KiloSessionId,
  type SessionActivity,
} from '@kilocode/cloud-agent-sdk';
import { createUserWebConnection } from '@kilocode/cloud-agent-sdk/user-web-connection';

import { createMobileAgentSessionManager } from '@/components/agents/mobile-session-manager';
import {
  type AppUnlockPreference,
  readAppUnlockPreference,
} from '@/lib/auth/app-unlock-preference';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { readStoredValue } from '@/lib/auth/secure-store-value';
import { subscribeSignOutActive } from '@/lib/auth/sign-out-state';
import { hasVisibleComposerText } from '@/lib/composer-text';
import { SESSION_INGEST_WS_URL } from '@/lib/config';
import {
  getAuthenticatedOwner,
  isAuthFenceCurrent,
  ownerMatchesUserId,
  subscribeAuthenticatedOwner,
} from '@/lib/context-scope';
import {
  presentedRaiseGate,
  readPresentedRaiseState,
  unavailableWhenRaiseStale,
} from '@/lib/notification-raise';
import { ackSessionAttention } from '@/lib/session-attention';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';
import { trpcClient } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';
import { createNativeUserWebConnectionLifecycleHooks } from '@/lib/user-web-connection-lifecycle';

export type NeedsInputAction = 'approve' | 'reply';

export type NeedsInputActionOutcome = 'ok' | 'retryable' | 'unavailable' | 'empty' | 'locked';

/** The id-bearing shape both standalone pending-request atoms hold. */
type PendingRequest = { requestId: string };

/**
 * The manager surface this entry point drives. Narrower than the SDK's
 * `SessionManager` so a test can drive it with a fake that only has to provide
 * the atoms this module reads.
 */
export type NeedsInputSessionManager = {
  switchSession(kiloSessionId: KiloSessionId): Promise<void>;
  respondToPermission(requestId: string, response: 'once'): Promise<void>;
  answerQuestion(requestId: string, answers: string[][]): Promise<void>;
  destroy(): void;
  /**
   * Whether this manager has already been torn down. Teardown can outlive the
   * auth transition that triggered it, so in-flight work treats a destroyed
   * manager as stale.
   */
  isDestroyed?: () => boolean;
  atoms: {
    activePermission: Atom<PendingRequest | null>;
    activeQuestion: Atom<PendingRequest | null>;
    /**
     * The session's activity. `connecting` means no snapshot has landed yet,
     * so an empty raise atom proves nothing; activity alone never proves the
     * connect ran — see `liveSnapshotLanded` for the evidence that does.
     */
    activity: Atom<SessionActivity>;
    /**
     * The resolved transport kind. Only `remote` and `cloud-agent` open a live
     * socket whose connect replays the pending asks; `read-only` (and the
     * `null` a failed resolve leaves behind) never does.
     */
    sessionType: Atom<ActiveSessionType | null>;
    /** True when the session structurally cannot accept input. */
    isReadOnly: Atom<boolean>;
    /** Agent lifecycle status; `error` / `disconnected` mean the open failed. */
    agentStatus: Atom<AgentStatus>;
  };
};

type ManagerFactoryOptions = {
  store: JotaiStore;
  organizationId: string | undefined;
  userId: string;
};

/**
 * The session row this module needs: existence, the manager's org scope, and
 * the status that decides a proven-absent raise's outcome.
 */
type SessionRow = {
  organization_id?: string | null;
  status?: string | null;
  /** When the stored row's status last changed, the raise's own identity. */
  status_updated_at?: string | null;
};

export type NeedsInputInteractionDeps = {
  /**
   * Session lookup that also yields the manager's organization scope.
   * Defaults to `cliSessionsV2.get`; `NOT_FOUND` means the notification is
   * stale rather than retryable.
   */
  getSession?: (kiloSessionId: string) => Promise<SessionRow>;
  /**
   * Manager factory. Defaults to the app's mobile manager over a native
   * user-web connection, matching `session-provider.tsx` without React.
   */
  createManager?: (options: ManagerFactoryOptions) => NeedsInputSessionManager;
  /** Jotai store the manager writes its atoms into. */
  store?: JotaiStore;
  /** Reads the authenticated user id that scopes the transcript cache. */
  getUserId?: () => Promise<string | null>;
  /**
   * Reads the App Lock preference before any state is read or action sent.
   * Defaults to the app's shared preference reader; tests may inject it.
   */
  readAppUnlockPreference?: () => Promise<AppUnlockPreference>;
  /** Records the session-attention ack after a successful interaction. */
  ack?: (kiloSessionId: string, status: string, statusUpdatedAt?: string | null) => void;
  /** Clock the wait for the raise is bounded by. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitBudgetMs?: number;
  pollIntervalMs?: number;
  /** Re-poll window for a raise that trails the live snapshot (see the constant). */
  missingRaiseSettleMs?: number;
};

export type NeedsInputInteractionInput = {
  /** Kilo session id from the notification payload. Never a cloud-agent id. */
  kiloSessionId: string;
  action: NeedsInputAction;
  /**
   * The raise the notification presents, from its payload (the session row's
   * status time as the push posted it). When present, the answer is sent only
   * while the session waits on that raise. Absent on a payload posted before
   * the field existed, which keeps the previous behaviour.
   */
  raiseId?: string;
  /** The typed answer for `reply`. Never read for `approve`. */
  text?: string;
  deps?: NeedsInputInteractionDeps;
};

/** Bounded wait for the raise to reach the manager's atoms. */
const DEFAULT_WAIT_BUDGET_MS = 8000;
const DEFAULT_POLL_INTERVAL_MS = 100;
/**
 * Extra time re-polled for a raise that trails the live snapshot. The transport
 * clears the pending sets on connect and replays whatever is still pending as
 * its own events right after, so a short settle window keeps that replay from
 * being misread as an absent raise.
 */
const DEFAULT_MISSING_RAISE_SETTLE_MS = 1000;

export async function runNeedsInputInteraction({
  kiloSessionId,
  action,
  raiseId,
  text,
  deps,
}: NeedsInputInteractionInput): Promise<NeedsInputActionOutcome> {
  const authEpoch = currentAuthEpoch();
  const capturedOwner = getAuthenticatedOwner();
  let isFenceCurrent = () => isAuthFenceCurrent(authEpoch, capturedOwner);
  if (!isFenceCurrent()) {
    return 'retryable';
  }

  // Biometric App Lock runs outside the mounted app tree on the headless
  // notification path, so approve and reply must refuse in place and let the
  // app authenticate. A preference the keychain cannot confirm leaves the
  // action unanswered rather than acting blind.
  const readUnlockPreference = deps?.readAppUnlockPreference ?? readAppUnlockPreference;
  let appUnlock: AppUnlockPreference = 'unreadable';
  try {
    appUnlock = await readUnlockPreference();
  } catch {
    // An unreadable preference stays 'unreadable' and refuses below.
  }
  if (!isFenceCurrent() || appUnlock === 'unreadable') {
    return 'retryable';
  }
  if (appUnlock === 'enabled') {
    return 'locked';
  }

  const replyText = text ?? '';
  // A reply with no answer text has nothing to send. Nothing is created and
  // the raise is untouched: the notification keeps its actions so the user can
  // tap Reply again with text. The same predicate the composer sends on decides
  // this, so a reply of only invisible characters is no answer here either.
  if (action === 'reply' && !hasVisibleComposerText(replyText)) {
    return 'empty';
  }

  const now = deps?.now ?? Date.now;
  const sleep = deps?.sleep ?? defaultSleep;
  const store = deps?.store ?? createStore();
  const ack = deps?.ack ?? ackSessionAttention;
  const getSession = deps?.getSession ?? defaultGetSession;
  const getUserId = deps?.getUserId ?? defaultGetUserId;
  const createManager = deps?.createManager ?? defaultCreateManager;
  const waitBudgetMs = deps?.waitBudgetMs ?? DEFAULT_WAIT_BUDGET_MS;
  const pollIntervalMs = deps?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const missingRaiseSettleMs = deps?.missingRaiseSettleMs ?? DEFAULT_MISSING_RAISE_SETTLE_MS;
  const fencedAck = (sessionId: string, status: string, statusUpdatedAt?: string | null): void => {
    if (isFenceCurrent()) {
      ack(sessionId, status, statusUpdatedAt);
    }
  };

  // The raise the notification offered. A card's Approve answers a permission
  // and a Reply answers a question; the status the answer names is the action's
  // kind. The raise itself is named by the payload's `raiseId` — the waiting
  // row's own status time — which both actions of one card share, because a
  // payload posted without an `attentionKind` offers both for the same raise.
  // A payload without an id falls back to the stored row's own status time,
  // which names the raise only while the row still reads that status.
  const answeredStatus = action === 'approve' ? 'permission' : 'question';
  let organizationId: string | undefined = undefined;
  let ackRaiseId: string | null = raiseId ?? null;
  // A payload that names its raise skips this read: the manager resolves its
  // organization scope and the gate checks the raise before anything is sent.
  // Only the legacy payload without a raise id needs the row for its ack here.
  if (raiseId === undefined) {
    try {
      const session = await getSession(kiloSessionId);
      if (!isFenceCurrent()) {
        return 'retryable';
      }
      organizationId = session.organization_id ?? undefined;
      // A row already reporting a different status has moved on from this raise:
      // its time names the next one, so the ack keeps the status alone.
      const stored = session.status === answeredStatus ? (session.status_updated_at ?? null) : null;
      ackRaiseId = stored;
    } catch (error) {
      if (!isFenceCurrent()) {
        return 'retryable';
      }
      // A session the user can no longer see is stale, not retryable; every
      // other read failure (deadline, 5xx, offline) may succeed on a later tap.
      if (readTrpcErrorField(error, 'code') === 'NOT_FOUND') {
        fencedAck(kiloSessionId, answeredStatus, ackRaiseId);
        return 'unavailable';
      }
      return 'retryable';
    }
  }

  try {
    const userId = (await getUserId()) ?? '';
    isFenceCurrent = () =>
      isAuthFenceCurrent(authEpoch, capturedOwner) && ownerMatchesUserId(capturedOwner, userId);
    if (!isFenceCurrent()) {
      return 'retryable';
    }
    const manager = createManager({ store, organizationId, userId });
    isFenceCurrent = () =>
      !(manager.isDestroyed?.() ?? false) &&
      isAuthFenceCurrent(authEpoch, capturedOwner) &&
      ownerMatchesUserId(capturedOwner, userId);
    try {
      if (!isFenceCurrent()) {
        return 'retryable';
      }
      // The id arrives from the notification payload as a plain string. A
      // payload without a raise id proved it is a real session above; one with
      // a raise id is validated by the answer-time gate before anything is
      // sent, so a stale notification may open the session before rejection.
      await manager.switchSession(kiloSessionId as KiloSessionId);
      if (!isFenceCurrent()) {
        return 'retryable';
      }
      const wait = await waitForPendingRequestId({
        store,
        manager,
        action,
        now,
        sleep,
        waitBudgetMs,
        pollIntervalMs,
        isCurrent: isFenceCurrent,
      });
      if (wait.kind === 'aborted') {
        return 'retryable';
      }
      let requestId = wait.kind === 'found' ? wait.requestId : null;
      if (requestId === null) {
        const resolution = await resolveMissingRequestId({
          store,
          manager,
          action,
          kiloSessionId,
          raiseId,
          sleep,
          pollIntervalMs,
          missingRaiseSettleMs,
          getSession,
          isCurrent: isFenceCurrent,
          // A raise that cannot be answered ends the raise for the user: it
          // was answered elsewhere, or no agent ever asked it (a status-only
          // raise). Ack it so the Agents row and tab badge stop offering a tap
          // that can no longer do anything — the same clear a successful
          // answer performs.
          ackGone: () => {
            fencedAck(kiloSessionId, answeredStatus, ackRaiseId);
          },
        });
        if (!isFenceCurrent()) {
          return 'retryable';
        }
        if (resolution.kind === 'answered') {
          requestId = resolution.requestId;
        } else if (resolution.kind === 'ended') {
          return resolution.outcome;
        } else {
          return await unavailableWhenRaiseStale({
            getSession,
            kiloSessionId,
            action,
            raiseId,
            ack: fencedAck,
            isCurrent: isFenceCurrent,
          });
        }
      }
      const gate = await presentedRaiseGate({
        getSession,
        kiloSessionId,
        action,
        raiseId,
        ack: fencedAck,
      });
      if (!isFenceCurrent()) {
        return 'retryable';
      }
      if (gate !== 'answer') {
        return gate;
      }
      await (action === 'approve'
        ? manager.respondToPermission(requestId, 'once')
        : manager.answerQuestion(requestId, [[replyText]]));
      if (!isFenceCurrent()) {
        return 'retryable';
      }
      fencedAck(kiloSessionId, answeredStatus, ackRaiseId);
      return 'ok';
    } finally {
      manager.destroy();
    }
  } catch {
    // Manager setup, the switch, the answer, and the ticket mint can all throw
    // on a dead transport. The raise is untouched, so a retry is safe.
    return 'retryable';
  }
}

/**
 * Read the request id of the pending raise that matches `action`, or null when
 * the manager's atoms hold no matching raise yet.
 */
function readPendingRequestId(
  store: JotaiStore,
  manager: NeedsInputSessionManager,
  action: NeedsInputAction
): string | null {
  const atom = action === 'approve' ? manager.atoms.activePermission : manager.atoms.activeQuestion;
  return store.get(atom)?.requestId ?? null;
}

/**
 * Wait for the matching raise to reach the atoms the in-app card reads. Polling
 * (rather than an atom subscription) keeps the whole wait on the injectable
 * clock, so tests settle deterministically.
 */
type PendingWaitResult =
  | { kind: 'found'; requestId: string }
  | { kind: 'timeout' }
  | { kind: 'aborted' };

async function waitForPendingRequestId(args: {
  store: JotaiStore;
  manager: NeedsInputSessionManager;
  action: NeedsInputAction;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  waitBudgetMs: number;
  pollIntervalMs: number;
  isCurrent: () => boolean;
}): Promise<PendingWaitResult> {
  const { store, manager, action, now, sleep, waitBudgetMs, pollIntervalMs, isCurrent } = args;
  const deadlineMs = now() + waitBudgetMs;
  for (;;) {
    if (!isCurrent()) {
      return { kind: 'aborted' };
    }
    const requestId = readPendingRequestId(store, manager, action);
    if (requestId !== null) {
      return { kind: 'found', requestId };
    }
    if (now() >= deadlineMs) {
      return { kind: 'timeout' };
    }
    // eslint-disable-next-line no-await-in-loop -- bounded poll cadence
    await sleep(pollIntervalMs);
    if (!isCurrent()) {
      return { kind: 'aborted' };
    }
  }
}

/**
 * Whether the manager holds positive evidence that a live transport opened and
 * its snapshot landed, which is what makes the empty raise atoms authoritative.
 *
 * Activity no longer being `connecting` is NOT that evidence on its own: a
 * failed `resolveSession` and a transport that could not be created both land
 * `idle` with no live socket at all, and a `read-only` (historical) resolution
 * never opens one. All of the following are required:
 * - a live transport kind (`remote` / `cloud-agent`) — never `read-only`, and
 *   never the `null` a failed resolve leaves behind;
 * - `isReadOnly` false, so the resolved session can actually accept an answer;
 * - the agent status is neither `error` nor `disconnected`, the two ways a
 *   resolved session fails before its snapshot ever lands;
 * - activity left `connecting`: a live transport processed its connect, which
 *   clears the pending sets and then replays whatever is still pending.
 */
function liveSnapshotLanded(store: JotaiStore, manager: NeedsInputSessionManager): boolean {
  const sessionType = store.get(manager.atoms.sessionType);
  if (sessionType !== 'remote' && sessionType !== 'cloud-agent') {
    return false;
  }
  if (store.get(manager.atoms.isReadOnly)) {
    return false;
  }
  const agentStatus = store.get(manager.atoms.agentStatus).type;
  if (agentStatus === 'error' || agentStatus === 'disconnected') {
    return false;
  }
  return store.get(manager.atoms.activity).type !== 'connecting';
}

/**
 * Classify a wait that ended with no matching raise in the atoms.
 *
 * Retryable — the raise may still be live, so the caller keeps the actions:
 * - the session has no proven live snapshot (still `connecting`, resolved
 *   `read-only`, or failed to resolve / open), so the empty atoms are silence
 *   rather than authoritative absence;
 * - a raise of the other kind is pending, so the wrong-kind tap must not end a
 *   live raise the other action can still answer;
 * - the action is a reply with no pending question: a reply only ends a raise
 *   it actually answered, and a permission raise (where no question can be
 *   pending) must stay open for its Approve control.
 *
 * Terminal otherwise: a live transport opened, its snapshot cleared the pending
 * sets and replayed whatever is still pending, so no pending raise means the
 * ask is gone. What the session's raise state says decides the outcome:
 * - the session's status is still a needs-input status — nobody answered the
 *   raise; there is only nothing left to forward it to. An approve ends the
 *   raise as the user's own action (`ok` — the user approved the raise the
 *   notification presented), which keeps a second tap after a transport fault
 *   succeeding instead of looping the gone body.
 * - the status moved on — the raise was answered elsewhere, so the outcome is
 *   `unavailable` ("no longer waiting").
 *
 * That replay follows the snapshot as its own events, so the atoms are
 * re-polled for a short settle window first and a matching raise that lands
 * with it is returned instead of being misread as gone.
 */
async function resolveMissingRequestId(args: {
  store: JotaiStore;
  manager: NeedsInputSessionManager;
  action: NeedsInputAction;
  kiloSessionId: string;
  /** The raise the notification presented, when its payload named one. */
  raiseId: string | undefined;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs: number;
  missingRaiseSettleMs: number;
  /** Fresh session read that yields the raise's current server-side status. */
  getSession: (kiloSessionId: string) => Promise<SessionRow>;
  /** Whether the captured auth epoch and owner are still current. */
  isCurrent: () => boolean;
  /** Clears the raise's attention once it is proven gone. */
  ackGone: () => void;
}): Promise<
  | {
      kind: 'answered';
      requestId: string;
    }
  | { kind: 'ended'; outcome: 'ok' | 'unavailable' }
  | { kind: 'retryable' }
  | { kind: 'aborted' }
> {
  const {
    store,
    manager,
    action,
    kiloSessionId,
    raiseId,
    sleep,
    pollIntervalMs,
    missingRaiseSettleMs,
    getSession,
    isCurrent,
    ackGone,
  } = args;
  const anyRaisePending = () =>
    store.get(manager.atoms.activePermission) !== null ||
    store.get(manager.atoms.activeQuestion) !== null;

  const polls = pollIntervalMs > 0 ? Math.ceil(missingRaiseSettleMs / pollIntervalMs) : 0;
  for (let poll = 0; poll < polls; poll += 1) {
    if (!isCurrent()) {
      return { kind: 'aborted' };
    }
    // eslint-disable-next-line no-await-in-loop -- bounded settle poll cadence
    await sleep(pollIntervalMs);
    if (!isCurrent()) {
      return { kind: 'aborted' };
    }
    const requestId = readPendingRequestId(store, manager, action);
    if (requestId !== null) {
      return { kind: 'answered', requestId };
    }
    if (!liveSnapshotLanded(store, manager) || anyRaisePending()) {
      return { kind: 'retryable' };
    }
  }

  if (!isCurrent()) {
    return { kind: 'aborted' };
  }
  if (!liveSnapshotLanded(store, manager) || anyRaisePending()) {
    return { kind: 'retryable' };
  }
  const raiseState = await readPresentedRaiseState({ getSession, kiloSessionId, raiseId });
  if (!isCurrent()) {
    return { kind: 'aborted' };
  }
  if (raiseState === 'unknown') {
    return { kind: 'retryable' };
  }
  if (raiseState === 'raised') {
    if (action === 'approve') {
      if (!isCurrent()) {
        return { kind: 'aborted' };
      }
      ackGone();
      return { kind: 'ended', outcome: 'ok' };
    }
    // A reply must never end a raise it did not answer: with the status still
    // raised and no question in the atoms, the raise may be a permission the
    // Approve control can still answer, so the actions stay.
    return { kind: 'retryable' };
  }
  if (!isCurrent()) {
    return { kind: 'aborted' };
  }
  ackGone();
  return { kind: 'ended', outcome: 'unavailable' };
}

/* eslint-disable require-await -- thin trpc / stored-value / timer passthroughs */
async function defaultGetSession(kiloSessionId: string): Promise<SessionRow> {
  return trpcClient.cliSessionsV2.get.query({ session_id: kiloSessionId });
}

/**
 * The active-user id, read through the one cross-platform SecureStore entry
 * point (`lib/auth/secure-store-value`) the glanceable sink and the in-app
 * approving surface also read: `expo-secure-store` exists on iOS and Android
 * alike, so no platform lacks the capability and this headless path keeps no
 * second, per-platform storage read. A headless Approve must resolve the same
 * account the in-app control would.
 */
async function defaultGetUserId(): Promise<string | null> {
  return readStoredValue(ACTIVE_USER_ID_KEY);
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}
/* eslint-enable require-await */

/**
 * The real manager: the same construction `session-provider.tsx` performs,
 * minus React. `getAuthToken` mints the same `activeSessions.createWebTicket`
 * the in-app connection uses.
 */
function defaultCreateManager(options: ManagerFactoryOptions): NeedsInputSessionManager {
  const capturedEpoch = currentAuthEpoch();
  const capturedOwner = getAuthenticatedOwner();
  let tornDown = false;
  const isCurrent = () =>
    !tornDown &&
    isAuthFenceCurrent(capturedEpoch, capturedOwner) &&
    ownerMatchesUserId(capturedOwner, options.userId);
  const connection = createUserWebConnection({
    websocketUrl: `${SESSION_INGEST_WS_URL}/api/user/web`,
    getAuthToken: async () => {
      if (!isCurrent()) {
        throw new Error('Authenticated owner changed');
      }
      const result = await trpcClient.activeSessions.createWebTicket.mutate();
      if (!isCurrent()) {
        throw new Error('Authenticated owner changed');
      }
      return result.token;
    },
    lifecycleHooks: createNativeUserWebConnectionLifecycleHooks(),
  });
  const manager = createMobileAgentSessionManager({
    store: options.store,
    userWebConnection: connection,
    organizationId: options.organizationId,
    userId: options.userId,
  });
  let unsubscribeOwner: (() => void) | undefined = undefined;
  let unsubscribeSignOut: (() => void) | undefined = undefined;
  const teardown = () => {
    if (tornDown) {
      return;
    }
    tornDown = true;
    unsubscribeOwner?.();
    unsubscribeSignOut?.();
    try {
      manager.destroy();
    } catch {
      // Best-effort teardown: nothing downstream can act on a failure.
    }
    try {
      connection.destroy();
    } catch {
      // Best-effort teardown: nothing downstream can act on a failure.
    }
  };
  const onAuthChange = () => {
    if (!isCurrent()) {
      teardown();
    }
  };
  unsubscribeOwner = subscribeAuthenticatedOwner(onAuthChange);
  unsubscribeSignOut = subscribeSignOutActive(onAuthChange);
  if (!isCurrent()) {
    teardown();
  }
  return {
    ...manager,
    destroy: teardown,
    isDestroyed: () => tornDown,
  };
}
