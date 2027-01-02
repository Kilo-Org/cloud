/* eslint-disable max-lines -- the approval flow re-checks its auth/org fence at every await in one file */
import { selectGlanceableWaitingSession } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { deriveApprovalKey } from '@kilocode/app-shared/approval-key';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';

import { isDeviceLocked } from '@/glanceable-android/live-update';
import { buildActiveSessionsTrayInput } from '@/lib/active-sessions-live';
import { readAppUnlockPreference } from '@/lib/auth/app-unlock-preference';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { isUnauthorizedTrpcError } from '@/lib/auth/trpc-unauthorized';
import { dismissNeedsInputNotification } from '@/lib/needs-input-notification';
import { ackSessionAttention } from '@/lib/session-attention';
import { trpcClient } from '@/lib/trpc';
import { isTerminalTrpcCode, readTrpcErrorField } from '@/lib/trpc-error';

import { answerSessionPermission } from './approve-ask';
import { NotApprovableError, resolveCloudAgentSessionId } from './cloud-agent-session';
import { getTerminalBlankEpoch, isGlanceableOrgLost } from './cleanup';
import { createGlanceablePublisher } from './create-publisher';
import { rankApprovableSessions } from './front-approval';
import { runOneShotPublish } from './one-shot-publish';
import { readSignedInScope } from './scope';
import { getGlanceableSinks } from './sink-registry';

/**
 * The widget's in-place Approve and the headless tRPC work behind it. The
 * Android widget host launches a headless JS task for a custom `clickAction`
 * (`register.ts`), so nothing here may touch React, a query client, or a toast:
 * the widget's own reserved line is the only feedback surface. New agent is not
 * an in-place action: it needs the composer, so both platforms open the app on
 * the new-session screen instead.
 *
 * The scope (personal vs organization) comes from the shared glanceable
 * resolver `readSignedInScope()`, exactly as the widget sink and the session
 * cards resolve it: the approving surface and the sink cannot disagree about
 * which account is current, and a locked or unconfirmed keychain is never read
 * as the personal scope. `trpcClient` reads the grant's token headlessly
 * through the UTS grant store, so a task with no Activity can authenticate.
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
  /** Sentinel connection id for a cloud-agent row. */
  connectionId?: string | null;
  /** The control-plane id this row already carries; absent on non-cloud rows. */
  cloudAgentSessionId?: string | null;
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
 * The waiting row the user has to act on. Delegates to the shared selector so
 * the tray decision, the waiting ask, and the widget's approval candidates use
 * the same attention membership and oldest-wait ranking.
 */
export function resolveWaitingSession(
  rows: readonly WaitingSessionRow[]
): WaitingSessionRow | null {
  return selectGlanceableWaitingSession(rows);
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

type VisiblePermissionMatch =
  | { kind: 'matched'; permissionId: string }
  | { kind: 'none' }
  | { kind: 'ambiguous' };

/**
 * Match the pending permission on `sessionId` whose hashed id equals the key
 * the widget displayed. Pending ids are deduplicated and every distinct id is
 * inspected: two different ids that both match the displayed key are ambiguous,
 * and an ambiguous read names no request at all.
 */
async function findVisiblePermissionId(
  sessionId: string,
  permissions: readonly unknown[],
  expectedApprovalKey: string
): Promise<VisiblePermissionMatch> {
  const ids = permissions.map(permission => permissionIdOf(permission));
  const permissionIds = [...new Set(ids.filter((id): id is string => id !== null))];
  let matched: string | null = null;
  for (const permissionId of permissionIds) {
    // eslint-disable-next-line no-await-in-loop -- hash in permission order, one at a time
    const approvalKey = await deriveApprovalKey(sessionId, permissionId, payload =>
      digestStringAsync(CryptoDigestAlgorithm.SHA256, payload)
    );
    if (approvalKey === expectedApprovalKey) {
      if (matched !== null) {
        return { kind: 'ambiguous' };
      }
      matched = permissionId;
    }
  }
  return matched === null ? { kind: 'none' } : { kind: 'matched', permissionId: matched };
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

/** How a terminal approval failure maps back to the widget's outcome. */
function classifyApproveFailure(
  error: unknown,
  organizationId: string | null
): 'stale' | 'open-app' | null {
  // The organization read needs an organization-bound grant this personal
  // grant cannot mint: the receiver refuses it before the procedure runs.
  // The permission may well still be pending, so the press is not stale:
  // the caller opens the app, where the permission can be answered.
  if (organizationId !== null && isUnauthorizedTrpcError(error)) {
    return 'open-app';
  }
  if (
    error instanceof NotApprovableError ||
    (error instanceof MobileUtsError && error.code === 'invalid_scope') ||
    isTerminalTrpcCode(readTrpcErrorField(error, 'code'))
  ) {
    return 'stale';
  }
  return null;
}

async function readPendingInteractions(
  organizationId: string | null,
  cloudAgentSessionId: string
): Promise<PendingRead> {
  try {
    return { kind: 'read', pending: await readPending(organizationId, cloudAgentSessionId) };
  } catch (error) {
    const failure = classifyApproveFailure(error, organizationId);
    if (failure === 'open-app') {
      return { kind: 'open-app' };
    }
    if (failure === 'stale') {
      return { kind: 'stale' };
    }
    throw error;
  }
}

/** One approve attempt: its outcome plus the tray rows it already fetched. */
type ApproveAttempt = {
  outcome: ApproveOutcome;
  sessions: readonly WaitingSessionRow[] | null;
};

/**
 * Answer exactly the permission the widget displayed. The key is a hash of
 * the visible session and permission ids; a press whose request was answered,
 * withdrawn, or replaced matches nothing and answers nothing.
 *
 * Ranked candidates are inspected lazily in rank order using the
 * `cloudAgentSessionId` the tray already returned, so the first match,
 * open-app, stale, or non-cloud stop never pays for pending reads or digests on
 * later candidates.
 */
async function approveVisiblePermission(
  organizationId: string | null,
  expectedApprovalKey: string | null,
  fence: ApproveFence
): Promise<ApproveAttempt> {
  if (isApproveFenceActive(fence)) {
    return { outcome: STALE_APPROVAL, sessions: null };
  }
  const { sessions } = await trpcClient.activeSessions.list.query(
    buildActiveSessionsTrayInput(organizationId)
  );
  if (isApproveFenceActive(fence)) {
    return { outcome: STALE_APPROVAL, sessions };
  }
  // The server binds the displayed key to the front of this same ranking, so
  // the bounded scan always reaches the displayed request first.
  const candidates = rankApprovableSessions(sessions).slice(0, MAX_APPROVAL_CANDIDATES);
  if (candidates.length === 0) {
    return {
      outcome: {
        kind: resolveWaitingSession(sessions) === null ? 'none' : 'no-permission',
        answeredSessionId: null,
      },
      sessions,
    };
  }

  if (expectedApprovalKey === null) {
    return { outcome: { kind: 'stale', answeredSessionId: null }, sessions };
  }
  for (const row of candidates) {
    let cloudAgentSessionId = row.cloudAgentSessionId ?? null;
    if (cloudAgentSessionId === null || cloudAgentSessionId.trim().length === 0) {
      try {
        // eslint-disable-next-line no-await-in-loop -- candidates are inspected lazily in rank order
        cloudAgentSessionId = await resolveCloudAgentSessionId(row.id);
      } catch (error) {
        if (isApproveFenceActive(fence)) {
          return { outcome: STALE_APPROVAL, sessions };
        }
        const failure = classifyApproveFailure(error, organizationId);
        if (failure === 'open-app') {
          return {
            outcome: { kind: 'no-permission', answeredSessionId: null },
            sessions,
          };
        }
        if (failure === 'stale') {
          return { outcome: STALE_APPROVAL, sessions };
        }
        throw error;
      }
      if (isApproveFenceActive(fence)) {
        return { outcome: STALE_APPROVAL, sessions };
      }
    }
    // The personal read refuses an organization session, so an organization
    // scope uses its own twin for both the read and the answer.
    // eslint-disable-next-line no-await-in-loop -- candidates are inspected lazily in rank order
    const read = await readPendingInteractions(organizationId, cloudAgentSessionId);
    if (isApproveFenceActive(fence)) {
      return { outcome: STALE_APPROVAL, sessions };
    }
    if (read.kind === 'open-app') {
      return {
        outcome: { kind: 'no-permission', answeredSessionId: null },
        sessions,
      };
    }
    if (read.kind === 'stale') {
      return {
        outcome: { kind: 'stale', answeredSessionId: null },
        sessions,
      };
    }
    // eslint-disable-next-line no-await-in-loop -- candidates are inspected lazily in rank order
    const match = await findVisiblePermissionId(
      row.id,
      read.pending.permissions,
      expectedApprovalKey
    );
    if (isApproveFenceActive(fence)) {
      return { outcome: STALE_APPROVAL, sessions };
    }
    if (match.kind === 'ambiguous') {
      return { outcome: STALE_APPROVAL, sessions };
    }
    if (match.kind === 'matched') {
      let answered = { success: false };
      try {
        // eslint-disable-next-line no-await-in-loop -- answer the first matching candidate
        answered = await answerSessionPermission({
          kiloSessionId: row.id,
          cloudAgentSessionId,
          organizationId,
          requestId: match.permissionId,
          response: 'once',
        });
      } catch (error) {
        if (isApproveFenceActive(fence)) {
          return { outcome: STALE_APPROVAL, sessions };
        }
        const failure = classifyApproveFailure(error, organizationId);
        if (failure === 'open-app') {
          return {
            outcome: { kind: 'no-permission', answeredSessionId: null },
            sessions,
          };
        }
        if (failure === 'stale') {
          return { outcome: STALE_APPROVAL, sessions };
        }
        throw error;
      }
      if (isApproveFenceActive(fence)) {
        return {
          outcome: { kind: 'approved', answeredSessionId: null },
          sessions,
        };
      }
      if (!answered.success) {
        return { outcome: STALE_APPROVAL, sessions };
      }
      ackSessionAttention(row.id, row.status, row.statusUpdatedAt);
      return {
        outcome: { kind: 'approved', answeredSessionId: row.id },
        sessions,
      };
    }
  }
  return { outcome: STALE_APPROVAL, sessions };
}

/**
 * Re-derive the glanceable snapshot from the tray rows the action already
 * fetched after a successful approve and hand it to every registered sink, so
 * the placed widget shows the new counts at once instead of waiting for the
 * next tray event.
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
async function republishTray(
  scope: WidgetScope,
  fence: ApproveFence,
  {
    sessions,
    skipWaitingAskSessionId,
  }: {
    sessions: readonly WaitingSessionRow[];
    skipWaitingAskSessionId?: string;
  }
): Promise<void> {
  const userId = scope.userId;
  if (userId === null || userId.trim().length === 0 || isApproveFenceActive(fence)) {
    return;
  }
  const context = { userId, organizationId: scope.organizationId };
  const publisher = createGlanceablePublisher({
    context,
    skipWaitingAskSessionId,
    redrawOnAskBound: false,
    replayOnSignOutCleared: false,
  });
  await runOneShotPublish(
    {
      context,
      skipWaitingAskSessionId,
      createPublisher: () => ({
        handleSessions: (rows, ctx) => {
          // Checked after ack hydration settles: a blank can land while the
          // wait runs, and it owns the surface over this republish.
          if (isApproveFenceActive(fence)) {
            return;
          }
          publisher.handleSessions(rows, ctx);
        },
        redraw: () => {
          // Checked after ask binding settles: a blank that landed meanwhile
          // owns the surface over this redraw.
          if (isApproveFenceActive(fence)) {
            return;
          }
          publisher.redraw();
        },
      }),
    },
    async publishRows => {
      await publishRows(sessions);
    }
  );
  await Promise.all(
    getGlanceableSinks()
      .flatMap(sink => [sink.waitForNativeStart?.(), sink.waitForNativeTerminal?.()])
      .filter((pending): pending is Promise<void> => pending !== undefined)
  );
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
    // The scope read goes through the shared resolver, so it belongs inside
    // the container: an unreadable or unconfirmed keychain must settle the
    // widget on its failure line rather than act on a guessed scope, and a
    // fence that trips during the read still owns the surface.
    const signedInScope = await readSignedInScope();
    if (isApproveFenceActive(fence)) {
      return { kind: 'stale' };
    }
    if (signedInScope.status === 'unavailable') {
      return { kind: 'failed' };
    }
    if (signedInScope.status !== 'known') {
      return { kind: 'stale' };
    }
    const scope: WidgetScope = {
      organizationId: signedInScope.organizationId,
      userId: signedInScope.userId,
    };
    if (!hasUserId(scope)) {
      return { kind: 'stale' };
    }
    const attempt = await approveVisiblePermission(
      scope.organizationId,
      expectedApprovalKey,
      fence
    );
    const outcome = attempt.outcome;
    if ((outcome.kind === 'approved' || outcome.kind === 'stale') && attempt.sessions !== null) {
      // A republish that fails must not turn a completed approve into `failed`:
      // the approve landed, the failure is reported by the sink guard, and the
      // next tray event redraws the counts.
      try {
        await republishTray(scope, fence, {
          sessions: attempt.sessions,
          skipWaitingAskSessionId: outcome.answeredSessionId ?? undefined,
        });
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
