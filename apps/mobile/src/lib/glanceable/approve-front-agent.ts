/* eslint-disable max-lines -- the injected-deps contract, the bounded ask wait, and the wired defaults stay together. */
import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  type KiloSessionId,
  type SessionManager,
  type UserWebConnection,
} from '@kilocode/cloud-agent-sdk';

import { buildActiveSessionsTrayInput } from '@/lib/active-sessions-live';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { isTerminalTrpcCode, readTrpcErrorField } from '@/lib/trpc-error';
import { type LiveSessionManagerHandle } from '@/components/agents/live-session-manager-registry';

import { whenGlanceableAckHydrationSettled } from './ack-hydration';
import { subscribeAskBound, whenAskBindingSettled } from './ask-binding';
import { resolveAnsweredRaises } from './attention-rows';
import { getTerminalBlankEpoch, isGlanceableOrgLost } from './cleanup';
import { createGlanceablePublisher } from './create-publisher';
import { type FrontApprovableRow, pickFrontApprovableSession } from './front-approval';
import { isPermissionNotPendingError } from './permission-not-pending';
import {
  getAuthenticatedGlanceableScopeKey,
  getLastGlanceableSnapshot,
  getLocalScopeKey,
  getRestoredSignedInScope,
  restorePersistedGlanceable,
} from './persist';
import { getGlanceableSinks } from './sink-registry';

/**
 * One waiting ask replayed by the wrapper. Only the id matters: the wrist
 * control always answers `once`, the same response the card's Allow Once sends.
 */
type FrontApprovalAsk = { requestId: string };

/** Bounded wait for the ask to replay on attach. */
const FRONT_APPROVAL_ASK_TIMEOUT_MS = 15_000;

/** Cadence of the bounded ask wait. */
const ASK_POLL_MS = 250;

/**
 * A not-yet-waiting manager must stay that way for this long before the ask is
 * called gone: a fresh attach resolves its metadata before the live transport
 * replays the pending request, so an immediate miss is not proof.
 */
const ASK_SETTLE_MS = 3000;

type FrontApprovalScope = {
  organizationId: string | null;
  userId: string | null;
};

export type FrontApprovalOutcome =
  | { kind: 'approved' }
  | { kind: 'nothing-to-approve' }
  /** The waiting row exists, but no ask is replayable on the session. */
  | { kind: 'request-gone' }
  | { kind: 'failed'; retryable: boolean };

/**
 * Every dependency of the approval, injected so the flow is unit-testable. The
 * defaults are wired in `defaultFrontApprovalDeps`.
 */
export type FrontApprovalDeps = {
  /** Selected organization id and active-user id, from the shared scope reads. */
  getScope(): Promise<FrontApprovalScope>;
  /** The same active-sessions list the glanceable snapshot is derived from. */
  listSessions(organizationId: string | null): Promise<readonly FrontApprovableRow[]>;
  /** The open screen's manager for this session, or null when it is not open. */
  getLiveSessionManager(sessionId: string): LiveSessionManagerHandle | null;
  /** A headless manager for a session no screen holds. The caller destroys it. */
  createLiveSessionManager(scope: FrontApprovalScope): Promise<LiveSessionManagerHandle>;
  /** Tear down a manager `createLiveSessionManager` made. Never a registered one. */
  destroyLiveSessionManager(handle: LiveSessionManagerHandle): void;
  /** The ack the permission card performs after a successful response. */
  ackSessionAttention(kiloSessionId: string, status: string, statusUpdatedAt?: string | null): void;
  /** Publish fresh rows to the glanceable sinks through the push sink loop. */
  refreshGlanceableSurfaces(input: {
    rows: readonly FrontApprovableRow[];
    scope: FrontApprovalScope;
    now: number;
  }): Promise<void>;
  /** The asks the manager currently replays, oldest first. */
  readPendingAsks(handle: LiveSessionManagerHandle): readonly FrontApprovalAsk[];
  /** False once the session is attached, loaded, and waiting on nothing. */
  isSessionStillWaiting(handle: LiveSessionManagerHandle): boolean;
  /** Retryable transport failures vs a terminal rejection (the ask is gone). */
  classifyFailure(error: unknown): 'retryable' | 'terminal';
  now(): number;
  sleep(ms: number): Promise<void>;
  askTimeoutMs?: number;
  askPollMs?: number;
  askSettleMs?: number;
};

/**
 * Approve the agent the wrist control is aimed at: the longest-waiting session
 * whose status is `permission`. Answers through the open screen's connection
 * when it holds that session, otherwise attaches a headless one, waits for the
 * replayed ask, responds `once`, acks attention exactly like the card, and
 * republishes the surfaces from fresh rows.
 */
export async function approveFrontAgent(deps?: FrontApprovalDeps): Promise<FrontApprovalOutcome> {
  return runApproval(deps ?? (await defaultFrontApprovalDeps()));
}

async function runApproval(deps: FrontApprovalDeps): Promise<FrontApprovalOutcome> {
  let scope: FrontApprovalScope | null = null;
  let rows: readonly FrontApprovableRow[] = [];
  try {
    scope = await deps.getScope();
    rows = await deps.listSessions(scope.organizationId);
  } catch (error) {
    // The primary scope/list read is I/O the surface cannot see: it must map to
    // the documented outcome instead of rejecting. Refresh when the scope is
    // known so a control that outlived its ask still disappears.
    if (scope !== null) {
      await refreshSurfaces(deps, scope);
    }
    return { kind: 'failed', retryable: deps.classifyFailure(error) === 'retryable' };
  }
  const front = pickFrontApprovableSession(rows);
  if (front === null) {
    // Still refresh: a control that outlived its ask must disappear.
    await refreshSurfaces(deps, scope);
    return { kind: 'nothing-to-approve' };
  }

  let handle = deps.getLiveSessionManager(front.id);
  let created = false;
  if (handle === null) {
    try {
      handle = await deps.createLiveSessionManager(scope);
    } catch (error) {
      // The factory can reject after it has already retained a connection; it
      // owns that teardown. The failure must still map to an outcome and refresh
      // the surfaces instead of escaping this function.
      await refreshSurfaces(deps, scope);
      return { kind: 'failed', retryable: deps.classifyFailure(error) === 'retryable' };
    }
    created = true;
    try {
      // The active-sessions row id is the kilo session id the manager switches
      // on (the route brands the same value the same way).
      await handle.manager.switchSession(front.id as KiloSessionId);
    } catch (error) {
      destroyHeadless(deps, handle);
      await refreshSurfaces(deps, scope);
      return { kind: 'failed', retryable: deps.classifyFailure(error) === 'retryable' };
    }
  }

  let outcome: FrontApprovalOutcome = { kind: 'failed', retryable: true };
  try {
    outcome = await answerFrontAsk(deps, handle, front);
  } finally {
    // Only a manager this call created: a registered one belongs to the screen.
    if (created) {
      destroyHeadless(deps, handle);
    }
  }
  await refreshSurfaces(deps, scope);
  return outcome;
}

/**
 * Tear down a manager this call created.
 *
 * Teardown runs from the approval's `finally`, so a rejection here would skip
 * the surface refresh and replace the outcome with a failure the wrist cannot
 * show. The handle is dropped either way, so a failed teardown has nothing left
 * to act on.
 */
function destroyHeadless(deps: FrontApprovalDeps, handle: LiveSessionManagerHandle): void {
  try {
    deps.destroyLiveSessionManager(handle);
  } catch {
    // Deliberate: see above.
  }
}

async function answerFrontAsk(
  deps: FrontApprovalDeps,
  handle: LiveSessionManagerHandle,
  front: FrontApprovableRow
): Promise<FrontApprovalOutcome> {
  const wait = await waitForAsk(deps, handle);
  if (wait.kind === 'timeout') {
    // The ask never replayed while the row still waited: a transport stall the
    // user can retry, not a rejection.
    return { kind: 'failed', retryable: true };
  }
  if (wait.kind === 'gone') {
    return { kind: 'request-gone' };
  }
  try {
    await handle.manager.respondToPermission(wait.requestId, 'once');
  } catch (error) {
    if (isPermissionNotPendingError(error)) {
      return { kind: 'request-gone' };
    }
    return { kind: 'failed', retryable: deps.classifyFailure(error) === 'retryable' };
  }
  // The same ack the permission card performs once the wrapper accepted it,
  // bound to the raise this row was waiting on.
  deps.ackSessionAttention(front.id, front.status, front.statusUpdatedAt);
  return { kind: 'approved' };
}

type AskWait = { kind: 'ask'; requestId: string } | { kind: 'gone' } | { kind: 'timeout' };

/** Re-read the replayed asks until one lands, the session stops waiting, or the bound. */
async function waitForAsk(
  deps: FrontApprovalDeps,
  handle: LiveSessionManagerHandle
): Promise<AskWait> {
  const deadline = deps.now() + (deps.askTimeoutMs ?? FRONT_APPROVAL_ASK_TIMEOUT_MS);
  const pollMs = deps.askPollMs ?? ASK_POLL_MS;
  const settleMs = deps.askSettleMs ?? ASK_SETTLE_MS;
  let notWaitingSince: number | null = null;
  for (;;) {
    const [ask] = deps.readPendingAsks(handle);
    if (ask !== undefined) {
      return { kind: 'ask', requestId: ask.requestId };
    }
    const now = deps.now();
    if (deps.isSessionStillWaiting(handle)) {
      notWaitingSince = null;
    } else {
      notWaitingSince ??= now;
      if (now - notWaitingSince >= settleMs) {
        return { kind: 'gone' };
      }
    }
    if (now >= deadline) {
      return { kind: 'timeout' };
    }
    // Polling is the contract: each read must land before the next sleep.
    // eslint-disable-next-line no-await-in-loop -- the bounded wait re-reads the ask between sleeps
    await deps.sleep(pollMs);
  }
}

/** Rebuild from fresh rows and hand the snapshot to the push sink loop. */
async function refreshSurfaces(deps: FrontApprovalDeps, scope: FrontApprovalScope): Promise<void> {
  try {
    const rows = await deps.listSessions(scope.organizationId);
    await deps.refreshGlanceableSurfaces({ rows, scope, now: deps.now() });
  } catch {
    // A failed refresh must not change the outcome: the next push republishes.
  }
}

/**
 * Derive the glanceable snapshot from the rows a caller already read and hand
 * it to the push sink loop. Wired as the default `refreshGlanceableSurfaces`
 * dep, so the wrist control and the needs-input action share one derive.
 *
 * The derive waits (bounded) for the session-attention ack store to hydrate
 * before it resolves the rows: this runs in a fresh headless process that did
 * not necessarily answer the raise, so before hydrating the store reads every
 * raise an earlier launch answered as unanswered — and would republish it as
 * waiting. The wait races the persisted-snapshot restore, so it costs nothing
 * when that read is the slower of the two.
 */
export async function refreshGlanceableSurfacesFromRows(input: {
  rows: readonly FrontApprovableRow[];
  scope: FrontApprovalScope;
  now: number;
}): Promise<void> {
  const { rows, scope } = input;
  if (scope.userId === null) {
    // No confirmed account: the push fence would reject the snapshot, so
    // there is nothing honest to publish.
    return;
  }
  const context = { userId: scope.userId, organizationId: scope.organizationId };
  const expectedScopeKey = buildOpaqueScopeKey(context);
  // Capture the fences before the awaits below: a terminal blank (sign-out,
  // org/account switch) or auth transition that lands while the restore or
  // hydration is pending must keep this stale-scope refresh off the surface.
  const blankEpochAtStart = getTerminalBlankEpoch();
  const authEpochAtStart = currentAuthEpoch();
  const capturedSnapshot = getLastGlanceableSnapshot();
  await Promise.all([
    // A freshly launched (headless) process has no in-memory fence yet; the
    // persisted one is what every pushed snapshot is fenced against.
    restorePersistedGlanceable(),
    whenGlanceableAckHydrationSettled(),
  ]);
  const fencesStillHold = () =>
    getTerminalBlankEpoch() === blankEpochAtStart &&
    isCurrentAuthEpoch(authEpochAtStart) &&
    !isSignOutActive() &&
    !isGlanceableOrgLost();
  if (!fencesStillHold()) {
    return;
  }
  // A local frame of another scope (including a terminal blank) owns the
  // surface now: this refresh belongs to a scope the process no longer acts
  // for, so it must not adopt its key or mirror its ask over that frame.
  const localScopeKey = getLocalScopeKey();
  if (localScopeKey !== null && localScopeKey !== expectedScopeKey) {
    return;
  }
  // Re-read the signed-in identity after the awaits too: the caller captured
  // its scope before the bounded ask wait, and a switch in between must not
  // republish the old scope's rows over the privacy blank. The restore just
  // cached the scope it read, so only a restore that could not confirm one
  // repeats the keychain reads.
  const restoredScope = getRestoredSignedInScope();
  const authenticatedScopeKey =
    restoredScope?.status === 'known'
      ? buildOpaqueScopeKey({
          userId: restoredScope.userId,
          organizationId: restoredScope.organizationId,
        })
      : await getAuthenticatedGlanceableScopeKey();
  if (authenticatedScopeKey !== expectedScopeKey) {
    return;
  }
  if (!fencesStillHold()) {
    return;
  }
  const currentLocalScopeKey = getLocalScopeKey();
  if (currentLocalScopeKey !== null && currentLocalScopeKey !== expectedScopeKey) {
    return;
  }
  // The caller captured `now` before the awaits above. A newer local
  // publication during those awaits keeps the surface: the publisher would
  // otherwise bump the revision over it with an older timestamp.
  const current = getLastGlanceableSnapshot();
  const frameUpdatedAt = new Date(input.now).toISOString();
  if (
    current !== null &&
    (frameUpdatedAt < current.updatedAt ||
      (current !== capturedSnapshot && frameUpdatedAt === current.updatedAt))
  ) {
    return;
  }
  const publisher = createGlanceablePublisher({
    context,
    now: () => input.now,
    redrawOnAskBound: false,
    replayOnSignOutCleared: false,
  });
  // Subscribe before the select starts its bind: the bind settles
  // asynchronously, and the headless caller must not end while the ask's
  // request binding is still reading, or the card would keep Approve hidden.
  const binding = { landed: false };
  const unsubscribeAskBound = subscribeAskBound(() => {
    binding.landed = true;
  });
  try {
    // A raise the user answered from the needs-input notification is no longer
    // waiting: count it the way the in-app list does, or the republished surface
    // contradicts the result notification. The publisher preserves held Home
    // widget details instead of wiping saved titles and approval keys.
    publisher.handleSessions(resolveAnsweredRaises(rows), context);
    await whenAskBindingSettled();
  } finally {
    unsubscribeAskBound();
  }
  if (binding.landed) {
    publisher.redraw();
  }
  // The headless caller's process can end as soon as this resolves: hold it
  // open until the native surfaces accepted the card start or terminal end.
  await Promise.all(
    getGlanceableSinks()
      .flatMap(sink => [sink.waitForNativeStart?.(), sink.waitForNativeTerminal?.()])
      .filter((pending): pending is Promise<void> => pending !== undefined)
  );
}

/**
 * Rebuild the glanceable surfaces from the tray without approving anything.
 *
 * The needs-input notification's headless Approve/Reply runs with no screen
 * mounted: it acks the raise, and a surface already showing that raise must be
 * republished at once rather than waiting for the next push (a status-only
 * raise never produces one). Uses the same default deps as the wrist control's
 * refresh, so the ack resolution can never disagree with the tray it reads.
 */
export async function refreshGlanceableSurfacesFromTray(): Promise<void> {
  const deps = await defaultFrontApprovalDeps();
  const scope = await deps.getScope();
  await refreshSurfaces(deps, scope);
}

/** Connections created for headless managers, so teardown can close the socket. */
const headlessConnections = new Map<SessionManager, UserWebConnection>();

/**
 * The active-sessions list the picker reads. It must be the same tray list the
 * glanceable snapshot (and therefore the `needsApproval` count that gates the
 * wrist control) is derived from: the tray input opts into the cloud-agent
 * merge, so a cloud-agent permission row counts as approvable. A bare
 * `buildActiveSessionsInput` read would hide that row from the picker and leave
 * the control offering an Approve that always answers `nothing-to-approve`.
 */
export function frontApprovalListInput(organizationId: string | null | undefined) {
  return buildActiveSessionsTrayInput(organizationId);
}

async function defaultFrontApprovalDeps(): Promise<FrontApprovalDeps> {
  const { getActiveUserId, getSelectedOrganizationId } = await import('@/lib/glanceable/scope');
  const { trpcClient } = await import('@/lib/trpc');
  const { createStore } = await import('jotai');
  const { createMobileAgentSessionManager } =
    await import('@/components/agents/mobile-session-manager');
  const { createMobileUserWebConnection } = await import('@/lib/user-web-connection-factory');
  const { getLiveSessionManager } =
    await import('@/components/agents/live-session-manager-registry');
  const { ackSessionAttention } = await import('@/lib/session-attention');

  return {
    getScope: async () => ({
      organizationId: await getSelectedOrganizationId(),
      userId: await getActiveUserId(),
    }),
    listSessions: async organizationId => {
      const response = await trpcClient.activeSessions.list.query(
        frontApprovalListInput(organizationId)
      );
      return response.sessions;
    },
    getLiveSessionManager,
    // eslint-disable-next-line require-await -- async by contract: ticket await lives in the factory
    createLiveSessionManager: async approvalScope => {
      const store = createStore();
      // A headless launch has no React provider to restore the grant: the
      // shared factory adopts it before confirming identity or minting.
      const connection = createMobileUserWebConnection({ restoreGrant: true });
      // Without a retain the connection never opens: `hasLifetime()` is false.
      // The release handle is not kept: teardown destroys the connection.
      connection.retain();
      try {
        const manager = createMobileAgentSessionManager({
          store,
          userWebConnection: connection,
          organizationId: approvalScope.organizationId ?? undefined,
        });
        headlessConnections.set(manager, connection);
        return { manager, store };
      } catch (error) {
        // A manager that never comes back would strand the retained socket: the
        // map entry is the only handle a later teardown has.
        connection.destroy();
        throw error;
      }
    },
    destroyLiveSessionManager: handle => {
      // Drop the map entry before the manager's own teardown runs: it is the
      // only handle to the retained socket, so a throwing teardown would
      // otherwise leak the connection.
      const connection = headlessConnections.get(handle.manager);
      if (connection !== undefined) {
        headlessConnections.delete(handle.manager);
        connection.destroy();
      }
      try {
        handle.manager.destroy();
      } catch {
        // Teardown is best-effort: nothing downstream can act on a failure, and
        // the approval's own refresh must still run.
      }
    },
    ackSessionAttention,
    refreshGlanceableSurfaces: refreshGlanceableSurfacesFromRows,
    readPendingAsks: handle => handle.store.get(handle.manager.atoms.pendingPermissions),
    isSessionStillWaiting: isManagerStillWaitingForApproval,
    classifyFailure: classifyFrontApprovalFailure,
    now: () => Date.now(),
    sleep: async ms => {
      await new Promise<void>(resolve => {
        setTimeout(resolve, ms);
      });
    },
  };
}

/** Retryable transport failures vs a terminal rejection the user cannot retry. */
export function classifyFrontApprovalFailure(error: unknown): 'retryable' | 'terminal' {
  return isTerminalTrpcCode(readTrpcErrorField(error, 'code')) ? 'terminal' : 'retryable';
}

/**
 * Whether the manager still shows this session blocked on a permission. A
 * pending permission is proof. So is an attach that has not finished: the
 * metadata load and the transport connect both precede the ask replay, and a
 * disconnected socket may still replay it.
 */
export function isManagerStillWaitingForApproval(handle: LiveSessionManagerHandle): boolean {
  const { manager, store } = handle;
  if (store.get(manager.atoms.pendingPermissions).length > 0) {
    return true;
  }
  if (store.get(manager.atoms.activePermission) !== null) {
    return true;
  }
  if (store.get(manager.atoms.isLoading)) {
    return true;
  }
  const activity = store.get(manager.atoms.activity);
  if (activity.type === 'connecting' || activity.type === 'retrying') {
    return true;
  }
  return store.get(manager.atoms.agentStatus).type === 'disconnected';
}
