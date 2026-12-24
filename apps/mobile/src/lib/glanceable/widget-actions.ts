/* eslint-disable max-lines -- one headless approve action: the shared auth/scope fence and its async boundaries stay beside the bounded tray scan and republish contract. */
import {
  buildGlanceableSnapshot,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { buildHomeWidgetDetails } from '@kilocode/app-shared/home-widget';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';

import { isDeviceLocked } from '@/glanceable-android/live-update';
import { buildActiveSessionsTrayInput, isAttentionStatus } from '@/lib/active-sessions-live';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { readStoredValue } from '@/lib/auth/secure-store-value';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { isUnauthorizedTrpcError } from '@/lib/auth/trpc-unauthorized';
import { dismissNeedsInputNotification } from '@/lib/needs-input-notification';
import { organizationIdFromStoredSelection } from '@/lib/organization-selection-value';
import { ackSessionAttention } from '@/lib/session-attention';
import {
  ACTIVE_USER_ID_KEY,
  APP_UNLOCK_ENABLED_KEY,
  ORGANIZATION_STORAGE_KEY,
} from '@/lib/storage-keys';
import { reportSecureStoreFailure } from '@/lib/telemetry/secure-store-events';
import { trpcClient } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';

import { whenGlanceableAckHydrationSettled } from './ack-hydration';
import { getTerminalBlankEpoch, isGlanceableOrgLost } from './cleanup';
import { rankApprovableSessions } from './front-approval';
import { setHomeWidgetDetails } from './home-widget-data';
import { resolveAnsweredRaises } from './attention-rows';
import { newestSessionTitle } from './newest-session';
import { getLastGlanceableSnapshot } from './persist';
import { getGlanceableSinks, writeGlanceableFrame } from './sink-registry';
import { getSurfaceExtras, setSurfaceExtras } from './surface-extras';

/**
 * The widget's in-place Approve and the headless tRPC work behind it. The
 * Android widget host launches a headless JS task for a custom `clickAction`
 * (`register.ts`), so nothing here may touch React, a query client, or a toast:
 * the widget's own reserved line is the only feedback surface. New agent is not
 * an in-place action: it needs the composer, so both platforms open the app on
 * the new-session screen instead.
 *
 * The scope (personal vs organization) comes from SecureStore, exactly as
 * `components/agents/mobile-session-manager.ts` picks org-scoped procedures
 * from the selected organization. `expo-secure-store` exists on both iOS and
 * Android, so neither platform lacks the capability and no per-platform storage
 * branch is kept: every read goes through `readStoredValue`, the app's one
 * cross-platform entry point, the same one `lib/glanceable/scope` reads.
 * `trpcClient` reads the grant's token headlessly through the UTS grant
 * store, so a task with no Activity can authenticate.
 */

/**
 * `none` = no waiting session to act on, so the caller opens the app instead.
 * `no-permission` = the widget cannot act in place: the waiting agent asks a
 * free-form question it must never invent an answer to, or the permission
 * belongs to an organization whose pending read this build cannot serve in
 * place. The caller opens the app.
 * `stale` = the request the widget displayed is no longer pending; nothing is
 * answered and the caller shows the current state instead.
 * `locked` = the device is locked behind the keyguard or Biometric App Lock is
 * enabled, so the approval must authenticate in the app; nothing is answered
 * here and the caller opens the app.
 */
type WidgetApproveResultKind =
  | 'approved'
  | 'none'
  | 'no-permission'
  | 'stale'
  | 'locked'
  | 'failed';

/** Bounds the tray reads one press makes while it looks for the displayed request. */
const MAX_APPROVAL_CANDIDATES = 3;

export type WidgetApproveResult = { kind: WidgetApproveResultKind };

/**
 * One approve attempt: the outcome the widget reports, plus the tray session it
 * answered. The id is what `runWidgetApprove` retires the raise's app-owned
 * notification with; every other outcome answers nothing, so it is null.
 *
 * A successful approve also records the answer before it returns
 * (`ackSessionAttention`), the way every other answer path does after a
 * successful response — the in-app permission card (`use-interaction-handlers`),
 * the notification's Approve and Reply (`notification-action-interaction`), and
 * the wrist control (`approve-front-agent`). The republish `runWidgetApprove`
 * runs next derives its counts from the tray through `resolveAnsweredRaises`,
 * and the tray row's status trails the control plane's sync: without the ack
 * that row still counts as waiting, so the redraw `register.ts` performs right
 * after the action shows the pre-action counts — the answered session still
 * presented as waiting — until the sync lands or the user refreshes.
 */
type ApproveOutcome = {
  kind: WidgetApproveResultKind;
  answeredSessionId: string | null;
};

/** One tray row, as the active-sessions cache returns it. */
export type WaitingSessionRow = {
  id: string;
  status: string;
  /** ISO 8601; when this session's status last changed. */
  statusUpdatedAt?: string | null;
  /** ISO 8601; when the session row was created. */
  createdAt?: string | null;
};

type WidgetScope = {
  organizationId: string | null;
  userId: string | null;
};

/**
 * The auth and glanceable-scope state an approve attempt started under. Every
 * await rechecks it so a sign-out, account switch, terminal blank, or
 * confirmed lost org cancels the attempt before it can answer or write into
 * the account that took over.
 */
type ApproveFence = {
  authEpoch: number;
  blankEpoch: number;
};

function captureApproveFence(): ApproveFence {
  return { authEpoch: currentAuthEpoch(), blankEpoch: getTerminalBlankEpoch() };
}

function isApproveFenceBroken(fence: ApproveFence): boolean {
  return (
    isSignOutActive() ||
    !isCurrentAuthEpoch(fence.authEpoch) ||
    getTerminalBlankEpoch() !== fence.blankEpoch ||
    isGlanceableOrgLost()
  );
}

const STALE_APPROVAL: ApproveOutcome = { kind: 'stale', answeredSessionId: null };

/**
 * The current wait, as the tray carries it: `statusUpdatedAt` first (when the
 * wait itself started), then `createdAt`. Null when no row stands in a
 * permission/question state.
 */
function waitingSince(row: WaitingSessionRow): number | null {
  const value = row.statusUpdatedAt ?? row.createdAt;
  if (value === undefined || value === null) {
    return null;
  }
  // `parseTimestamp`, not `Date`: `createdAt` reaches the client as raw
  // PostgreSQL text, which Hermes cannot parse on its own.
  const at = parseTimestamp(value).getTime();
  return Number.isNaN(at) ? null : at;
}

/**
 * The oldest row the user has to act on: the attention statuses in
 * `lib/active-sessions-live.ts` (`question`/`permission`), ranked by
 * `statusUpdatedAt` then `createdAt`. An untimed row ranks after every timed
 * one, and a tie keeps the earlier row. Used to tell a tray with a wait the
 * widget cannot answer from one with nothing waiting; the row the widget
 * approves is `pickFrontApprovableSession`'s oldest `permission`. Pure, so the
 * decision is unit-tested without tRPC.
 */
export function resolveWaitingSession(
  rows: readonly WaitingSessionRow[]
): WaitingSessionRow | null {
  let waiting: WaitingSessionRow | null = null;
  let waitingAt: number | null = null;
  for (const row of rows) {
    if (isAttentionStatus(row.status)) {
      const at = waitingSince(row);
      // The earliest wait wins; a row with no usable timestamp ranks after
      // every timed one, and a tie keeps the row that came first.
      const isEarlier = waiting === null || (at !== null && (waitingAt === null || at < waitingAt));
      if (isEarlier) {
        waiting = row;
        waitingAt = at;
      }
    }
  }
  return waiting;
}

/**
 * One pending permission's request id, or null when the entry carries none.
 * The control plane types each entry as `unknown`
 * (`services/cloud-agent-next/src/shared/protocol.ts`), so decode the single
 * field the answer needs before branching.
 */
function permissionIdOf(permission: unknown): string | null {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- untyped tRPC boundary value
  if (typeof permission !== 'object' || permission === null || !('id' in permission)) {
    return null;
  }
  const id = permission.id;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- untyped tRPC boundary value
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * One read whose failure must stay observable: reported at warning level and
 * rethrown, so the widget action settles on `failed` rather than acting on a
 * value it could not read — the same report-and-rethrow shape
 * `writeStoredValue` has for the write side.
 */
async function readStoredValueReported(key: string): Promise<string | null> {
  try {
    return await readStoredValue(key);
  } catch (error) {
    reportSecureStoreFailure('read', error);
    throw error;
  }
}

async function readStoredScope(): Promise<WidgetScope> {
  const [storedOrganization, userId] = await Promise.all([
    readStoredValueReported(ORGANIZATION_STORAGE_KEY),
    readStoredValueReported(ACTIVE_USER_ID_KEY),
  ]);
  return {
    organizationId: organizationIdFromStoredSelection(storedOrganization),
    userId: userId ?? null,
  };
}

/**
 * The first pending permission on `sessionId` whose hashed ids equal the key
 * the widget displayed, or null when none matches. Sequential so the search
 * stops at the first match.
 */
async function findVisiblePermissionId(
  sessionId: string,
  permissions: readonly unknown[],
  expectedApprovalKey: string
): Promise<string | null> {
  for (const permission of permissions) {
    const permissionId = permissionIdOf(permission);
    if (permissionId !== null) {
      // eslint-disable-next-line no-await-in-loop -- sequential: stops at the first match
      const approvalKey = await digestStringAsync(
        CryptoDigestAlgorithm.SHA256,
        JSON.stringify([sessionId, permissionId])
      );
      if (approvalKey === expectedApprovalKey) {
        return permissionId;
      }
    }
  }
  return null;
}

/** The pending read this action consumes: only its permissions are matched. */
type PendingInteractions = { permissions: readonly unknown[] };

type PendingRead =
  | { kind: 'read'; pending: PendingInteractions }
  | { kind: 'stale' }
  | { kind: 'open-app' };

function readPending(
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<PendingInteractions> {
  return organizationId
    ? trpcClient.organizations.cloudAgentNext.getPendingInteractions.query({
        cloudAgentSessionId,
        organizationId,
      })
    : trpcClient.cloudAgentNext.getPendingInteractions.query({ cloudAgentSessionId });
}

async function readPendingInteractions(
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<PendingRead> {
  try {
    return { kind: 'read', pending: await readPending(organizationId, cloudAgentSessionId) };
  } catch (error) {
    if (error instanceof MobileUtsError && error.code === 'invalid_scope') {
      return { kind: 'stale' };
    }
    // The organization read needs an organization-bound grant this personal
    // grant cannot mint: the receiver refuses it before the procedure runs.
    // The permission may well still be pending, so the press is not stale:
    // the caller opens the app, where the permission can be answered.
    if (organizationId !== null && isUnauthorizedTrpcError(error)) {
      return { kind: 'open-app' };
    }
    throw error;
  }
}

/**
 * Answer exactly the permission the widget displayed. The key is a hash of
 * the visible session and permission ids; a press whose request was answered,
 * withdrawn, or replaced matches nothing and answers nothing.
 */
async function approveVisiblePermission(
  organizationId: string | null,
  expectedApprovalKey: string | null,
  fence: ApproveFence
): Promise<ApproveOutcome> {
  if (isApproveFenceBroken(fence)) {
    return STALE_APPROVAL;
  }
  const { sessions } = await trpcClient.activeSessions.list.query(
    buildActiveSessionsTrayInput(organizationId)
  );
  if (isApproveFenceBroken(fence)) {
    return STALE_APPROVAL;
  }
  // The server binds the displayed key to the front of this same ranking, so
  // the bounded scan always reaches the displayed request first.
  const candidates = rankApprovableSessions(sessions).slice(0, MAX_APPROVAL_CANDIDATES);
  if (candidates.length === 0) {
    return {
      kind: resolveWaitingSession(sessions) === null ? 'none' : 'no-permission',
      answeredSessionId: null,
    };
  }

  if (expectedApprovalKey === null) {
    return STALE_APPROVAL;
  }
  for (const row of candidates) {
    // Sequential and bounded: each read can stop the search once it matches.
    // eslint-disable-next-line no-await-in-loop -- see above
    const session = await trpcClient.cliSessionsV2.get.query({ session_id: row.id });
    if (isApproveFenceBroken(fence)) {
      return STALE_APPROVAL;
    }
    const cloudAgentSessionId = session.cloud_agent_session_id;
    if (cloudAgentSessionId !== null) {
      // The personal read refuses an organization session, so an organization
      // scope uses its own twin for both the read and the answer.
      // eslint-disable-next-line no-await-in-loop -- see above
      const read = await readPendingInteractions(organizationId, cloudAgentSessionId);
      if (isApproveFenceBroken(fence)) {
        return STALE_APPROVAL;
      }
      if (read.kind === 'open-app') {
        return { kind: 'no-permission', answeredSessionId: null };
      }
      if (read.kind === 'stale') {
        return STALE_APPROVAL;
      }
      const pending = read.pending;
      // eslint-disable-next-line no-await-in-loop -- see above
      const permissionId = await findVisiblePermissionId(
        row.id,
        pending.permissions,
        expectedApprovalKey
      );
      if (isApproveFenceBroken(fence)) {
        return STALE_APPROVAL;
      }
      if (permissionId !== null) {
        const answer = { sessionId: cloudAgentSessionId, permissionId, response: 'once' as const };
        // eslint-disable-next-line no-await-in-loop -- the matching request is answered once
        await (organizationId
          ? trpcClient.organizations.cloudAgentNext.answerPermission.mutate({
              ...answer,
              organizationId,
            })
          : trpcClient.cloudAgentNext.answerPermission.mutate(answer));
        // The answer landed for the starting scope. If a blank or account
        // switch arrived while it was in flight, do not record the ack or
        // report the session as answered in the scope that took over.
        if (isApproveFenceBroken(fence)) {
          return { kind: 'approved', answeredSessionId: null };
        }
        ackSessionAttention(row.id, row.status, row.statusUpdatedAt);
        return { kind: 'approved', answeredSessionId: row.id };
      }
    }
  }
  return STALE_APPROVAL;
}

/**
 * Re-derive the glanceable snapshot from the tray after a successful approve
 * and hand it to every registered sink, so the placed widget shows the new
 * counts at once instead of waiting for the next tray event.
 *
 * Gated exactly like `GlanceablePublisher.isGated`: a terminal blank that lands
 * while the action runs — sign-out, an account or org switch, or a confirmed
 * lost org — owns the surface, and publishing here would put the counts it
 * blanked back on screen. `blankEpochAtStart` is the epoch the action saw when
 * it started, so an epoch that advanced before this press (an earlier
 * sign-out, long since republished) never silences it.
 *
 * The derive waits (bounded) for the session-attention store to hydrate: this
 * press runs in a fresh headless process, so before hydrating the store reads
 * every raise the person answered in an earlier launch as unanswered.
 */
async function republishTray(scope: WidgetScope, fence: ApproveFence): Promise<void> {
  if (scope.userId === null || scope.userId.length === 0) {
    return;
  }
  if (isApproveFenceBroken(fence)) {
    return;
  }
  // The press runs in a fresh headless process, so the ack store has not read
  // its KV yet and would count a raise answered in an earlier launch as waiting.
  // The bounded wait races the tray read, so it costs nothing when the read is
  // the slower of the two.
  const [{ sessions }] = await Promise.all([
    trpcClient.activeSessions.list.query(buildActiveSessionsTrayInput(scope.organizationId)),
    whenGlanceableAckHydrationSettled(),
  ]);
  // Checked after the read, not before: the tray fetch is another window in
  // which a blank, account switch, or lost org can land, and it owns the
  // surface over this republish.
  if (isApproveFenceBroken(fence)) {
    return;
  }
  setHomeWidgetDetails(buildHomeWidgetDetails(resolveAnsweredRaises(sessions)));
  const snapshot: GlanceableAgentsSnapshot = buildGlanceableSnapshot({
    // A raise the user answered from the needs-input notification is no longer
    // waiting: count it the way the in-app list does.
    sessions: resolveAnsweredRaises(sessions),
    userId: scope.userId,
    organizationId: scope.organizationId,
    now: Date.now(),
    previousRevision: getLastGlanceableSnapshot()?.revision ?? 0,
  });
  setSurfaceExtras({
    ...getSurfaceExtras(),
    newestSessionTitle: newestSessionTitle(sessions),
  });
  // `writeGlanceableFrame` with the action's scope, never a bare `publish`: the
  // ongoing card outlives the JS process, and a widget press runs in a fresh
  // headless one, where the sink has no card it started itself. Only
  // `startOrUpdate` re-posts the fixed native id from the post-action counts —
  // `publish` alone only updates a card this process already started, so the
  // shade would keep the pre-action snapshot.
  writeGlanceableFrame(getGlanceableSinks(), snapshot, scope);
}

/**
 * Run the widget's in-place Approve. Every failure is contained here: a
 * rejected call reports `failed` so the widget can say so and keep Approve
 * offered.
 */
export async function runWidgetApprove(
  expectedApprovalKey: string | null
): Promise<WidgetApproveResult> {
  // Capture the auth and publication fences as the action starts; every await
  // reruns them so a sign-out, account switch, terminal blank, or confirmed
  // lost org cancels the attempt before it can answer or write elsewhere.
  const fence = captureApproveFence();
  try {
    // A lock-screen press runs headlessly; the keyguard must win before any
    // storage read or tRPC call, and `isDeviceLocked` already fails closed.
    if (isDeviceLocked()) {
      return { kind: 'locked' };
    }
    if (isApproveFenceBroken(fence)) {
      return { kind: 'stale' };
    }
    // Biometric App Lock runs outside the mounted tree on the widget's headless
    // path, so approve must refuse in place and hand the press to the app. A
    // failed preference read fails closed rather than approving blind.
    const appUnlock = await readStoredValueReported(APP_UNLOCK_ENABLED_KEY);
    if (isApproveFenceBroken(fence)) {
      return { kind: 'stale' };
    }
    if (appUnlock === 'enabled') {
      return { kind: 'locked' };
    }
    // The scope read is a storage call, so it belongs inside the container: a
    // rejection must settle the widget on its failure line instead of leaving
    // the progress line up with nothing driving it.
    const scope = await readStoredScope();
    if (isApproveFenceBroken(fence)) {
      return { kind: 'stale' };
    }
    if (scope.userId === null || scope.userId.length === 0) {
      return { kind: 'stale' };
    }
    const outcome = await approveVisiblePermission(
      scope.organizationId,
      expectedApprovalKey,
      fence
    );
    if ((outcome.kind === 'approved' || outcome.kind === 'stale') && !isApproveFenceBroken(fence)) {
      // A republish that fails must not turn a completed approve into `failed`:
      // the approve landed, the failure is reported by the sink guard, and the
      // next tray event redraws the counts.
      try {
        await republishTray(scope, fence);
      } catch {
        // Contained: the approve's own result stands.
      }
    }
    if (outcome.answeredSessionId !== null && !isApproveFenceBroken(fence)) {
      // Retire the raise's app-owned notification. The mount that re-plans the
      // posted set is not mounted on this headless path, and a widget press
      // posts no result notification the way the notification's own Approve
      // does, so nothing else takes the answered raise off the shade: it would
      // keep presenting an idle session as needs-input with its Approve action.
      // Awaited — the headless task ends with this promise — and contained,
      // because the approve already landed and a failed dismissal must not turn
      // it into the widget's failure line.
      await dismissNeedsInputNotification(outcome.answeredSessionId);
    }
    return { kind: outcome.kind };
  } catch {
    return { kind: 'failed' };
  }
}
