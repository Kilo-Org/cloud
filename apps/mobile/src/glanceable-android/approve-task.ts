import { AppRegistry } from 'react-native';
import { z } from 'zod';

import { readAppUnlockPreference } from '@/lib/auth/app-unlock-preference';
import { applyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
import {
  approveFollowedSession,
  restoreFollowedSessionsFromStorage,
  unfollowDismissedSession,
} from '@/lib/glanceable/session-follow';
import { restorePersistedGlanceable } from '@/lib/glanceable/persist';
import { republishAnsweredAsk } from '@/lib/glanceable/republish-ask';
import { registerGlanceableSink } from '@/lib/glanceable/sink-registry';
import { readWaitingAsk } from '@/lib/glanceable/waiting-ask';

import { androidSink } from './android-sink';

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

// A headless redraw has no Activity and no app root, so nothing else has
// loaded the Android sink by the time the republish below runs; without the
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
 * Handle one headless task delivery and update the notification in place. Never
 * throws: the worker completes from the headless task's finish, so a rejection
 * would only lose the state the user needs to see.
 *
 * Aggregate Approve taps are legacy: the aggregate card shows counts only, so
 * the task restores state and redraws the notification for in-app review without
 * answering or clearing the ask. Session approvals and dismissals remain.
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
  if (readAggregateApproveTarget(input) === null) {
    // An aggregate Approve must name the exact request it was displayed for.
    // Fail closed on an unbound or malformed tap instead of acting on it.
    return;
  }
  try {
    await applyStoredLanguage();
    await restorePersistedGlanceable();
    const ask = await readWaitingAsk();
    if (ask === null) {
      // Nothing is recorded, so there is no card to redraw.
      return;
    }
    // Redraw the current card without answering, clearing or acking the ask.
    await republishAnsweredAsk(ask, false);
  } catch {
    // The next publish corrects the surface; a headless rejection would only
    // lose the redraw.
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
    await applyStoredLanguage();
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
