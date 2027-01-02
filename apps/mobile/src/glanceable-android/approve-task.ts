import { AppRegistry } from 'react-native';
import { z } from 'zod';

import { readAppUnlockPreference } from '@/lib/auth/app-unlock-preference';
import { applyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
import {
  approveFollowedSession,
  restoreFollowedSessionsFromStorage,
  unfollowDismissedSession,
} from '@/lib/glanceable/session-follow';
import { registerGlanceableSink } from '@/lib/glanceable/sink-registry';

import { androidSink } from './android-sink';

/**
 * The JS bodies the ongoing notification's Approve action runs headless.
 *
 * Two registrations share this module. `handleApproveTask` answers the ask the
 * app recorded, and the entry registers it under `APPROVE_WORKER_TASK_KEY`,
 * the Kotlin worker's `TASK_NAME`; `runApproveTask` is registered under
 * `APPROVE_AGENT_TASK_KEY` by `registerApproveTask`, the legacy key the
 * `ActiveAgentsApproveTaskService` chain starts. That legacy chain carries no
 * request identity, so `runApproveTask` fails closed without an explicit
 * runner. Only the strings cross the native boundary.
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

// A headless approve run has no Activity and no app root, so nothing else has
// loaded the Android sink by the time a republish runs; without the
// registration the new record would reach no surface and the notification would
// keep asking. The registry is a Set, so the foreground path registering the
// same sink again is a no-op.
registerGlanceableSink(androidSink);

/**
 * Biometric App Lock runs outside the mounted tree on Android's headless
 * notification paths, so approve must refuse in place and leave the
 * notification intact for the user to open and authenticate. A preference the
 * keychain cannot confirm fails closed rather than approving blind.
 */
async function isBiometricAppLockBlocking(): Promise<boolean> {
  return (await readAppUnlockPreference()) !== 'disabled';
}

/**
 * Answer a session notification's Approve or Dismiss. Never throws: the worker
 * completes from the headless task's finish, so a rejection would only lose the
 * state the user needs to see. Aggregate Approve intents are refused: the
 * aggregate card hides the session and command, so they route to the app for
 * informed confirmation instead of approving headlessly.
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
  // Aggregate Approve intents are refused: the aggregate card does not display
  // the session or command being approved, so it routes to the app instead.
  return;
}

/**
 * Run one approval headless, from the ongoing notification's Approve action.
 *
 * An explicit `approve` runner is required: the legacy headless task has no
 * request identity, so without one this returns immediately and never approves.
 *
 * The stored language goes first, for the same reason a widget redraw applies
 * it: the process has no Activity, so nothing else has switched i18n and the
 * surface the approval republishes would render English. Then the injected
 * runner answers the recorded request and republishes the surfaces.
 *
 * A rejection never reaches Android — `AppRegistry.startHeadlessTask` only
 * finishes the native task for a resolved promise, so a rejection would hold
 * the service's wake lock until its timeout. Every failure is swallowed here,
 * and the surface republish inside the service is what shows the user whether
 * the approval landed.
 */
export async function runApproveTask(approve?: ApproveRunner): Promise<void> {
  // The legacy `APPROVE_AGENT_TASK_KEY` task arrives with an empty data map and
  // no request identity, so it must never approve whatever ask happens to be
  // in front. Refuse before any side effect and let the native task finish.
  if (!approve) {
    return;
  }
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
    await applyStoredLanguage();
  } catch {
    // Swallowed by design; see the doc comment above.
  }
}

/**
 * The registered legacy task. Android passes an empty data map with no request
 * identity, so it resolves without approving anything.
 */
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
