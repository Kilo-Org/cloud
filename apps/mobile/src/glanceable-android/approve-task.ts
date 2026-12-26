import { AppRegistry } from 'react-native';
import { z } from 'zod';

import { i18n } from '@/i18n';
import { readStoredValue } from '@/lib/auth/secure-store-value';
import { applyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
import {
  approveFollowedSession,
  restoreFollowedSessionsFromStorage,
  unfollowDismissedSession,
} from '@/lib/glanceable/session-follow';
import { runGlanceableApprove } from '@/lib/glanceable/approve-ask';
import { restorePersistedGlanceable } from '@/lib/glanceable/persist';
import { republishAnsweredAsk } from '@/lib/glanceable/republish-ask';
import { registerGlanceableSink } from '@/lib/glanceable/sink-registry';
import { readWaitingAsk, recordWaitingAsk, type WaitingAsk } from '@/lib/glanceable/waiting-ask';
import { dismissNeedsInputNotification } from '@/lib/needs-input-notification';
import { APP_UNLOCK_ENABLED_KEY } from '@/lib/storage-keys';
import { reportSecureStoreFailure } from '@/lib/telemetry/secure-store-events';

import {
  androidSink,
  renderStoredSnapshotWithNotice,
  setGlanceableActionApproving,
  setGlanceableActionNotice,
} from './android-sink';

/**
 * The JS bodies the ongoing notification's Approve action runs headless.
 *
 * Two registrations share this module. `handleApproveTask` answers the ask the
 * app recorded, and the entry registers it under `APPROVE_WORKER_TASK_KEY`,
 * the Kotlin worker's `TASK_NAME`; `runApproveTask` runs the front-approval
 * service and is registered under `APPROVE_AGENT_TASK_KEY` by
 * `registerApproveTask`, the key the `ActiveAgentsApproveTaskService` chain
 * starts. Only the strings cross the native boundary.
 *
 * The recorded waiting ask is the only thing `handleApproveTask` answers —
 * never the snapshot's counts — and it also names the ids the republish below
 * needs.
 *
 * The key the `ActiveAgentsApproveTaskService` chain starts. One literal,
 * exported so contract tests can check it against the Kotlin service: a
 * mismatch would leave that notification action with no task.
 */
export const APPROVE_AGENT_TASK_KEY = 'ActiveAgentsApprove';

/**
 * The key the `ActiveAgentsApproveWorker` chain starts. The app entry
 * registers `handleApproveTask` under this exported key, so the JS side has a
 * single definition checked against the Kotlin worker's `TASK_NAME`.
 */
export const APPROVE_WORKER_TASK_KEY = 'KiloActiveAgentsApprove';

/** The approval the task runs. Injected so the flow is unit-testable. */
export type ApproveRunner = () => Promise<void>;

/**
 * The session and request a session notification's Approve names. The Kotlin
 * worker passes the extras as task data.
 */
const sessionApproveTargetSchema = z.object({
  session_id: z.string().min(1),
  approval_key: z.string().min(1),
});

/**
 * The exact session and permission an aggregate notification's Approve tap
 * names. Both identifiers are required: an unbound or malformed tap answers
 * nothing rather than acting on whatever ask currently occupies the record.
 */
const aggregateApproveTargetSchema = z.object({
  session_id: z.string().min(1),
  permission_id: z.string().min(1),
});

/**
 * The Kotlin receiver's dismissal action (`ActiveAgentsActionReceiver.ACTION_DISMISS`).
 * One literal on both sides: a mismatch would leave a swiped card followed.
 */
export const SESSION_DISMISS_ACTION = 'com.kilocode.activeagentsliveupdate.action.DISMISS';

const sessionDismissSchema = z.object({
  action: z.literal(SESSION_DISMISS_ACTION),
  session_id: z.string().min(1),
});

function readSessionApproveTarget(
  input: unknown
): { sessionId: string; approvalKey: string } | null {
  const parsed = sessionApproveTargetSchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  return { sessionId: parsed.data.session_id, approvalKey: parsed.data.approval_key };
}

function readAggregateApproveTarget(
  input: unknown
): { sessionId: string; permissionId: string } | null {
  const parsed = aggregateApproveTargetSchema.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  return { sessionId: parsed.data.session_id, permissionId: parsed.data.permission_id };
}

function askMatchesAggregateTarget(
  ask: WaitingAsk,
  target: { sessionId: string; permissionId: string }
): boolean {
  return ask.kiloSessionId === target.sessionId && ask.boundPermissionId === target.permissionId;
}

/**
 * Settle the record after a replaced request. A mismatch seen inside the
 * service, or a record that now names a different request, keeps the newer
 * ask; only a record still naming the tapped request is cleared.
 */
async function settleReplacedAsk(
  aggregateTarget: { sessionId: string; permissionId: string },
  sawMismatch: () => boolean
): Promise<WaitingAsk | null> {
  if (sawMismatch()) {
    return null;
  }
  const current = await readWaitingAsk();
  if (current !== null && !askMatchesAggregateTarget(current, aggregateTarget)) {
    return current;
  }
  recordWaitingAsk(null);
  return null;
}

// A headless approve run has no Activity and no app root, so nothing else has
// loaded the Android sink by the time the republish below runs; without the
// registration the new record would reach no surface and the notification would
// keep asking. The registry is a Set, so the foreground path registering the
// same sink again is a no-op.
registerGlanceableSink(androidSink);

/** The failure line the notification carries until the next tap or publish. */
const APPROVE_FAILED_KEY = 'glanceable.approveFailed';

/**
 * Biometric App Lock runs outside the mounted tree on Android's headless
 * notification paths, so approve must refuse in place and leave the
 * notification intact for the user to open and authenticate. A failed
 * preference read fails closed rather than approving blind.
 */
async function isBiometricAppLockBlocking(): Promise<boolean> {
  try {
    return (await readStoredValue(APP_UNLOCK_ENABLED_KEY)) === 'enabled';
  } catch (error) {
    reportSecureStoreFailure('read', error);
    return true;
  }
}

function translate(key: string): string {
  return i18n.t(key);
}

/**
 * Show the retryable failure line: prefix it to the stored snapshot the app last
 * published, so a headless tap that cannot reach the backend still reports the
 * failure the user's tap produced. Awaited, because the render is the only
 * thing that carries the line to the notification and the task may finish right
 * after it; a failed render is dropped — the republish below draws the line
 * again from the same stored counts.
 */
async function showApproveFailed(ask: WaitingAsk): Promise<void> {
  setGlanceableActionNotice(translate(APPROVE_FAILED_KEY));
  try {
    await renderStoredSnapshotWithNotice({
      userId: ask.userId,
      organizationId: ask.organizationId,
    });
  } catch {
    // The republish corrects the surface; the notification keeps its action.
  }
}

/**
 * Show the answer in flight: the card reads "Approving…" and drops Approve until
 * the answer settles. Best-effort: the republish after the answer redraws it.
 */
async function showApproving(ask: WaitingAsk): Promise<void> {
  setGlanceableActionApproving(true);
  try {
    await renderStoredSnapshotWithNotice({
      userId: ask.userId,
      organizationId: ask.organizationId,
    });
  } catch {
    // The answer still runs; the republish below corrects the surface.
  }
}

/**
 * Answer the recorded ask and update the notification in place. Never throws:
 * the worker completes from the headless task's finish, so a rejection would
 * only lose the failure state the user needs to see. A thrown error is a
 * retryable failure — keep the ask, show the line, leave Approve for another tap.
 *
 * The failure line is drawn twice: before the republish, so the user does not
 * wait out the refresh's poll budget to learn the tap failed, and again after it,
 * because the republish writes the notification and re-selects the ask from the
 * tray — a line drawn only first can be pruned by the render that follows it,
 * and the user would then see the failure nowhere. Both draws are awaited: the
 * task resolves once the last render has reached the notification, so a headless
 * process cannot exit with the update still in flight.
 */
export async function handleApproveTask(input?: unknown): Promise<void> {
  // A swiped session notification is an Unfollow (spec "Android: actions" 4):
  // the receiver already cancelled the card; this stops following the session
  // and deletes its server row. Never throws: the worker completes from the
  // task's finish, and a rejection would leave the row behind with no retry.
  const dismissed = sessionDismissSchema.safeParse(input);
  if (dismissed.success) {
    try {
      await unfollowDismissedSession(dismissed.data.session_id);
    } catch {
      // A failed delete stays recorded for the scope teardown's cleanup.
    }
    return;
  }
  if (await isBiometricAppLockBlocking()) {
    return;
  }
  // A session notification's Approve names its own session and request: the
  // same revalidating answer the aggregate card runs, for that exact session.
  const sessionTarget = readSessionApproveTarget(input);
  if (sessionTarget !== null) {
    await applyLanguageBestEffort();
    try {
      // The card is answered under the account and organization it was followed
      // in, and a cold process holds none of them yet: rebuild the persisted set
      // first, as the aggregate branch restores its persisted scope. A card
      // outside the current scope is cancelled there, and a set that cannot be
      // read answers nothing — the tap then leaves Approve in place.
      const known = await restoreFollowedSessionsFromStorage();
      if (!known) {
        return;
      }
      await approveFollowedSession(sessionTarget.sessionId, sessionTarget.approvalKey);
    } catch {
      // Swallowed by design: the task must settle so the worker completes, and
      // Approve stays on the notification for another tap.
    }
    return;
  }
  const aggregateTarget = readAggregateApproveTarget(input);
  if (aggregateTarget === null) {
    // An aggregate Approve must name the exact request it was displayed for.
    // Fail closed on an unbound or malformed tap instead of acting on the
    // recorded ask, which may already name a different request.
    return;
  }
  let ask: WaitingAsk | null = null;
  let failed = false;
  let locked = false;
  // Only an ask the answer ended leaves a stale tray row to skip. A retryable
  // failure (and an unexpected throw) keeps the ask waiting, and the republish
  // has to re-select it so the next tap answers the same session.
  let askEnded = false;
  try {
    // A headless run has no app root, so nothing else applies the stored
    // language — and both the failure line below and the notification the
    // republish renders must be in the user's language, not English.
    await applyStoredLanguage();
    // The ask is fenced on the scope this process publishes, and that scope key
    // is the persisted one on a cold headless process: restore it before the
    // mirrored ask is read, or a record left by a signed-out account or another
    // organization would be answered.
    await restorePersistedGlanceable();
    ask = await readWaitingAsk();
    if (ask === null) {
      // Nothing is recorded, so there is no ask to answer and no action to drop.
      return;
    }
    if (!askMatchesAggregateTarget(ask, aggregateTarget)) {
      // The recorded ask is no longer the request this tap was shown for.
      // Redraw the current card without answering, clearing or acking it.
      await republishAnsweredAsk(ask, false);
      return;
    }
    await showApproving(ask);
    const aggregateMismatch = { value: false };
    const result = await runGlanceableApprove({
      now: () => Date.now(),
      aggregateTarget: {
        kiloSessionId: aggregateTarget.sessionId,
        permissionId: aggregateTarget.permissionId,
      },
      onAggregateMismatch: () => {
        aggregateMismatch.value = true;
      },
    });
    // A replaced request ends nothing: the session still waits on the live one,
    // so the republish must keep its row instead of skipping it.
    askEnded = result.kind === 'approved' || (result.kind === 'gone' && result.replaced !== true);
    if (result.kind === 'gone') {
      if (result.replaced === true) {
        // A mid-flight replacement moves the recorded ask to a newer request;
        // keep that newer record instead of wiping it, and redraw its card.
        const newer = await settleReplacedAsk(aggregateTarget, () => aggregateMismatch.value);
        if (newer !== null) {
          ask = newer;
        }
      } else {
        // Answered elsewhere or no longer pending: dropping the record drops Approve.
        recordWaitingAsk(null);
      }
    } else if (result.kind === 'retryable') {
      // Keep the record: the notification keeps Approve for another tap.
      failed = true;
    } else if (result.kind === 'locked') {
      // Biometric App Lock is enabled: nothing was answered. The record keeps
      // its Approve, and the draw below clears the in-flight pill without a
      // failure line or a republish polled as answered.
      locked = true;
    }
  } catch {
    // Keep the recorded ask and its Approve; only the failure line is needed.
    failed = ask !== null;
  }
  // Settled either way: the next draw shows the answer, the failure, or Approve again.
  setGlanceableActionApproving(false);
  if (ask === null) {
    return;
  }
  if (locked) {
    try {
      await renderStoredSnapshotWithNotice({
        userId: ask.userId,
        organizationId: ask.organizationId,
      });
    } catch {
      // The next publish corrects the surface; the ask keeps its Approve.
    }
    return;
  }
  if (askEnded) {
    // The same raise is presented twice: on this card and on the app-owned
    // needs-input notification, which is a separate carrier with its own
    // Approve action. The mount that re-plans the posted set is not mounted on
    // this headless path, so nothing else takes the answered raise off the
    // shade; awaited, because the headless task ends with this promise.
    await dismissNeedsInputNotification(ask.kiloSessionId);
  }
  if (failed) {
    await showApproveFailed(ask);
  }
  await republishAnsweredAsk(ask, askEnded);
  if (failed) {
    await showApproveFailed(ask);
  }
}

/**
 * Run one approval headless, from the ongoing notification's Approve action.
 *
 * The stored language goes first, for the same reason a widget redraw applies
 * it: the process has no Activity, so nothing else has switched i18n and the
 * surface the approval republishes would render English. Then the same service
 * the phone's permission card backs runs, and it republishes the surfaces
 * before it resolves.
 *
 * A rejection never reaches Android — `AppRegistry.startHeadlessTask` only
 * finishes the native task for a resolved promise, so a rejection would hold
 * the service's wake lock until its timeout. Every failure is swallowed here,
 * and the surface republish inside the service is what shows the user whether
 * the approval landed.
 */
export async function runApproveTask(
  approve: ApproveRunner = loadApproveFrontAgent
): Promise<void> {
  if (await isBiometricAppLockBlocking()) {
    return;
  }
  await applyLanguageBestEffort();
  try {
    await approve();
  } catch {
    // Swallowed by design; see the doc comment above.
  }
}

/**
 * The language is copy only: a failure there must not swallow the tap the user
 * made, so it is best-effort and the approval runs in whatever language the
 * process already has.
 */
async function applyLanguageBestEffort(): Promise<void> {
  try {
    // The import does double duty: it registers the Android sink the refreshed
    // surfaces have to reach, and it hands over the one language step a
    // headless process has nothing else to run.
    //
    // Loaded on task fire, not at app entry: the widget register module pulls in
    // the widget sink and an `AppState` listener, which this chain's own task
    // never needs.
    const { applyWidgetLanguage } = await import('./register');
    await applyWidgetLanguage();
  } catch {
    // Swallowed by design; see the doc comment above.
  }
}

/** The wired default: the one s2 approval service both wrists share. */
async function loadApproveFrontAgent(): Promise<void> {
  const { approveFrontAgent } = await import('@/lib/glanceable/approve-front-agent');
  await approveFrontAgent();
}

/** The registered task. Android passes an empty data map, which is ignored. */
async function approveTask(): Promise<void> {
  await runApproveTask();
}

/**
 * Register the headless task for the notification action. Called from the app
 * entry, before `expo-router/entry`: Android can deliver the action to a cold
 * process that never had a widget redraw.
 */
export function registerApproveTask(): void {
  AppRegistry.registerHeadlessTask(APPROVE_AGENT_TASK_KEY, () => approveTask);
}
