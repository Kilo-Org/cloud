/* eslint-disable max-lines -- the approval flow re-checks its auth/org fence at every await in one file */
import {
  buildGlanceableSnapshot,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { buildHomeWidgetDetails } from '@kilocode/app-shared/home-widget';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';

import { isDeviceLocked } from '@/glanceable-android/live-update';
import { buildActiveSessionsTrayInput, isAttentionStatus } from '@/lib/active-sessions-live';
import { readAppUnlockPreference } from '@/lib/auth/app-unlock-preference';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { readStoredValue } from '@/lib/auth/secure-store-value';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { isUnauthorizedTrpcError } from '@/lib/auth/trpc-unauthorized';
import { dismissNeedsInputNotification } from '@/lib/needs-input-notification';
import { organizationIdFromStoredSelection } from '@/lib/organization-selection-value';
import { ackSessionAttention } from '@/lib/session-attention';
import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';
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
 * The auth/org state a press must still belong to before any read or write.
 * Captured when the action starts so sign-out, an account switch, a terminal
 * blank, or a confirmed lost organization that lands later fences the action.
 */
type ApproveFence = {
  authEpoch: number;
  blankEpoch: number;
};

function isApproveFenceActive(fence: ApproveFence): boolean {
  return (
    isSignOutActive() ||
    !isCurrentAuthEpoch(fence.authEpoch) ||
    getTerminalBlankEpoch() !== fence.blankEpoch ||
    isGlanceableOrgLost()
  );
}

const hasUserId = (scope: WidgetScope): boolean =>
  scope.userId !== null && scope.userId.trim().length > 0;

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
 * the widget displayed, or null when none matches. Every valid id's digest is
 * computed in parallel, then matched in the original permission order so the
 * result is the first match exactly as a sequential scan would choose.
 */
async function findVisiblePermissionId(
  sessionId: string,
  permissions: readonly unknown[],
  expectedApprovalKey: string
): Promise<string | null> {
  const permissionIds = permissions
    .map(permission => permissionIdOf(permission))
    .filter((permissionId): permissionId is string => permissionId !== null);
  const approvalKeys = await Promise.all(
    permissionIds.map(permissionId =>
      digestStringAsync(CryptoDigestAlgorithm.SHA256, JSON.stringify([sessionId, permissionId]))
    )
  );
  return permissionIds.find((_, index) => approvalKeys[index] === expectedApprovalKey) ?? null;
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
 *
 * Each ranked candidate is inspected (session lookup, pending read, digest
 * match) in parallel, and the results are consumed in candidate rank order so
 * the first match, open-app, stale, or rejection keeps the same precedence a
 * sequential scan had, while a first match acts without waiting for slower
 * later candidates.
 */
async function approveVisiblePermission(
  organizationId: string | null,
  expectedApprovalKey: string | null,
  fence: ApproveFence
): Promise<ApproveOutcome> {
  if (isApproveFenceActive(fence)) {
    return STALE_APPROVAL;
  }
  const { sessions } = await trpcClient.activeSessions.list.query(
    buildActiveSessionsTrayInput(organizationId)
  );
  if (isApproveFenceActive(fence)) {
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
    return { kind: 'stale', answeredSessionId: null };
  }
  type CandidateInspection =
    | { kind: 'no-cloud' }
    | { kind: 'no-match' }
    | { kind: 'open-app' }
    | { kind: 'stale-read' }
    | { kind: 'fence' }
    | { kind: 'match'; cloudAgentSessionId: string; permissionId: string };

  const inspectCandidate = async (
    row: (typeof candidates)[number]
  ): Promise<CandidateInspection> => {
    const session = await trpcClient.cliSessionsV2.get.query({ session_id: row.id });
    if (isApproveFenceActive(fence)) {
      return { kind: 'fence' };
    }
    const cloudAgentSessionId = session.cloud_agent_session_id;
    if (cloudAgentSessionId === null) {
      return { kind: 'no-cloud' };
    }
    // The personal read refuses an organization session, so an organization
    // scope uses its own twin for both the read and the answer.
    const read = await readPendingInteractions(organizationId, cloudAgentSessionId);
    if (isApproveFenceActive(fence)) {
      return { kind: 'fence' };
    }
    if (read.kind === 'open-app') {
      return { kind: 'open-app' };
    }
    if (read.kind === 'stale') {
      return { kind: 'stale-read' };
    }
    const permissionId = await findVisiblePermissionId(
      row.id,
      read.pending.permissions,
      expectedApprovalKey
    );
    if (isApproveFenceActive(fence)) {
      return { kind: 'fence' };
    }
    if (permissionId === null) {
      return { kind: 'no-match' };
    }
    return { kind: 'match', cloudAgentSessionId, permissionId };
  };

  // Start every inspection in parallel, but consume them in rank order so the
  // first match acts without waiting for slower later candidates. Settling each
  // promise immediately attaches a rejection handler, so a later candidate's
  // rejection is contained once an earlier match returns.
  const settleInspection = async (
    inspection: Promise<CandidateInspection>
  ): Promise<{ ok: true; inspection: CandidateInspection } | { ok: false; error: unknown }> => {
    try {
      return { ok: true, inspection: await inspection };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const inspections = candidates.map(row => settleInspection(inspectCandidate(row)));
  // A fence that tripped while the candidates were starting owns the surface:
  // nothing may be mutated, acked, dismissed, or republished.
  if (isApproveFenceActive(fence)) {
    return STALE_APPROVAL;
  }
  let match: {
    row: (typeof candidates)[number];
    cloudAgentSessionId: string;
    permissionId: string;
  } | null = null;
  for (const [index, outcomePromise] of inspections.entries()) {
    // eslint-disable-next-line no-await-in-loop -- consume candidates in rank order
    const outcome = await outcomePromise;
    if (!outcome.ok) {
      throw outcome.error;
    }
    const inspection = outcome.inspection;
    if (inspection.kind === 'fence') {
      return STALE_APPROVAL;
    }
    if (inspection.kind === 'open-app') {
      return { kind: 'no-permission', answeredSessionId: null };
    }
    if (inspection.kind === 'stale-read') {
      return { kind: 'stale', answeredSessionId: null };
    }
    if (inspection.kind === 'match') {
      const row = candidates[index];
      if (row !== undefined) {
        match = {
          row,
          cloudAgentSessionId: inspection.cloudAgentSessionId,
          permissionId: inspection.permissionId,
        };
        break;
      }
    }
  }
  if (match === null || isApproveFenceActive(fence)) {
    return STALE_APPROVAL;
  }
  const answer = {
    sessionId: match.cloudAgentSessionId,
    permissionId: match.permissionId,
    response: 'once' as const,
  };
  await (organizationId
    ? trpcClient.organizations.cloudAgentNext.answerPermission.mutate({
        ...answer,
        organizationId,
      })
    : trpcClient.cloudAgentNext.answerPermission.mutate(answer));
  if (isApproveFenceActive(fence)) {
    return { kind: 'approved', answeredSessionId: null };
  }
  ackSessionAttention(match.row.id, match.row.status, match.row.statusUpdatedAt);
  return { kind: 'approved', answeredSessionId: match.row.id };
}

/**
 * Re-derive the glanceable snapshot from the tray after a successful approve
 * and hand it to every registered sink, so the placed widget shows the new
 * counts at once instead of waiting for the next tray event.
 *
 * Gated exactly like `GlanceablePublisher.isGated`: a terminal blank that lands
 * while the action runs — sign-out, an account or org switch, or a confirmed
 * lost org — owns the surface, and publishing here would put the counts it
 * blanked back on screen. `fence` is the auth/blank state the action saw when
 * it started, so a transition that happened before this press (an earlier
 * sign-out, long since republished) never silences it.
 *
 * The derive waits (bounded) for the session-attention store to hydrate: this
 * press runs in a fresh headless process, so before hydrating the store reads
 * every raise the person answered in an earlier launch as unanswered.
 */
async function republishTray(scope: WidgetScope, fence: ApproveFence): Promise<void> {
  const userId = scope.userId;
  if (userId === null || userId.trim().length === 0 || isApproveFenceActive(fence)) {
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
  // which a blank can land, and it owns the surface over this republish.
  if (isApproveFenceActive(fence)) {
    return;
  }
  setHomeWidgetDetails(buildHomeWidgetDetails(resolveAnsweredRaises(sessions)));
  const snapshot: GlanceableAgentsSnapshot = buildGlanceableSnapshot({
    // A raise the user answered from the needs-input notification is no longer
    // waiting: count it the way the in-app list does.
    sessions: resolveAnsweredRaises(sessions),
    userId,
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
  // Capture the auth/org state as the action starts; every later await
  // re-checks it, so a transition that lands mid-flight supersedes this press.
  const fence: ApproveFence = {
    authEpoch: currentAuthEpoch(),
    blankEpoch: getTerminalBlankEpoch(),
  };
  try {
    if (isApproveFenceActive(fence)) {
      return { kind: 'stale' };
    }
    // A lock-screen press runs headlessly; the keyguard must win before any
    // storage read or tRPC call, and `isDeviceLocked` already fails closed.
    if (isDeviceLocked()) {
      return { kind: 'locked' };
    }
    // Biometric App Lock runs outside the mounted tree on the widget's headless
    // path, so approve must refuse in place and hand the press to the app. A
    // preference the keychain cannot confirm leaves the action failed rather
    // than answering blind.
    const appUnlock = await readAppUnlockPreference();
    if (appUnlock === 'enabled') {
      return { kind: 'locked' };
    }
    if (appUnlock === 'unreadable') {
      return { kind: 'failed' };
    }
    if (isApproveFenceActive(fence)) {
      return { kind: 'stale' };
    }
    // The scope read is a storage call, so it belongs inside the container: a
    // rejection must settle the widget on its failure line instead of leaving
    // the progress line up with nothing driving it.
    const scope = await readStoredScope();
    if (isApproveFenceActive(fence) || !hasUserId(scope)) {
      return { kind: 'stale' };
    }
    const outcome = await approveVisiblePermission(
      scope.organizationId,
      expectedApprovalKey,
      fence
    );
    if (outcome.kind === 'approved' || outcome.kind === 'stale') {
      // A republish that fails must not turn a completed approve into `failed`:
      // the approve landed, the failure is reported by the sink guard, and the
      // next tray event redraws the counts.
      try {
        await republishTray(scope, fence);
      } catch {
        // Contained: the approve's own result stands.
      }
    }
    if (outcome.answeredSessionId !== null && !isApproveFenceActive(fence)) {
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
    return { kind: isApproveFenceActive(fence) ? 'stale' : 'failed' };
  }
}
