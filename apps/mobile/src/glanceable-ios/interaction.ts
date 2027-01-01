// `expo-widgets` is iOS-only by capability (WidgetKit/ActivityKit); the type is
// the press envelope the Live Activity's Approve arrives in.
import { type UserInteractionEvent } from 'expo-widgets';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { applyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
import { approvalKeyOf } from '@/lib/glanceable/approval-key';
import { type GlanceableApproveResult, runGlanceableApprove } from '@/lib/glanceable/approve-ask';
import { restorePersistedGlanceable } from '@/lib/glanceable/persist';
import { republishAnsweredAsk } from '@/lib/glanceable/republish-ask';
import { readSignedInScope } from '@/lib/glanceable/scope';
import { readWaitingAsk, recordWaitingAsk, type WaitingAsk } from '@/lib/glanceable/waiting-ask';
import {
  getLiveActivityEnabled,
  whenLiveActivityPreferenceLoaded,
} from '@/lib/hooks/use-live-activity-preference';

import { getActiveAgentsLiveActivity, LIVE_ACTIVITY_NAME } from './active-agents-live-activity';
import {
  GLANCEABLE_APPROVE_TARGET,
  GLANCEABLE_APPROVE_TARGET_PREFIX,
  parseAggregateApproveTarget,
} from './approve-target';
import {
  renderStoredSnapshotWithNotice,
  setGlanceableActionApproving,
  setGlanceableActionNotice,
} from './ios-sink';
import {
  beginSessionCardPress,
  findSessionCard,
  renderSessionCardPress,
  type SessionActivity,
  sessionCardPressKey,
} from './session-card-press';
import { isSessionCardScopeCurrent, readSessionCardScopes } from './session-card-scope';

/**
 * What a button press on the Live Activity does.
 *
 * The press arrives as an in-process event: expo-widgets' `LiveActivityIntent`
 * performs in the app's process and posts to `NotificationCenter`
 * (`ios/Widgets/WidgetsEvents.swift`), and the app's subscription forwards it to
 * `handleGlanceableInteraction`. Approve answers the ask without the app, through
 * the same `runGlanceableApprove` body the in-app control uses, so the surface
 * and the app cannot disagree. The aggregate card's body opens the agents list
 * on its own deep link. A session card's Approve answers the request that card
 * shows; its body and its Open control open that session by deep link.
 */

/** The Approve target the layout's button carries. */
export { GLANCEABLE_APPROVE_TARGET };

/** The one failure line the toast carries; the card keeps its Approve tap. */
const APPROVE_FAILED_KEY = 'glanceable.approveFailed';

/** What the caller — and the test — gets back from one press. */
export type GlanceableInteractionOutcome =
  /** A press from another surface: never answered here. */
  | { kind: 'ignored' }
  /** A press from this surface carrying a target no button declares. */
  | { kind: 'unhandled' }
  | GlanceableApproveResult;

/**
 * Whether the press came from this app's Active Agents Live Activity.
 *
 * A Live Activity's dynamic content is rendered with the ActivityKit activity
 * id as its node name (`ios/Widgets/WidgetLiveActivity.swift` passes
 * `context.activityID`), so a press from this card reports that id as its
 * source, while a home-screen widget reports its widget name. A press belongs
 * to this surface when it names one of this activity's instances; the
 * registered name is accepted as well so a widget-style source cannot be
 * mistaken for a foreign one. Any other source is another layout's press.
 *
 * Ended instances count: `getInstances()` omits them by default, but a terminal
 * card stays on screen until ActivityKit dismisses it, and a press from it is a
 * press on a control the user can see and must route like any other rather
 * than drop. `includeEnded` still excludes dismissed cards, which no press can
 * come from.
 */
function isActiveAgentsLiveActivity(source: string): boolean {
  if (source === LIVE_ACTIVITY_NAME) {
    return true;
  }
  try {
    return getActiveAgentsLiveActivity()
      .getInstances(true)
      .some(instance => instance.getId() === source);
  } catch {
    // An unreadable or unsupported surface is not an identity: dropping the
    // press beats answering a target that may belong to another layout.
    return false;
  }
}

/**
 * The stored switch after its read settles, for a press with no mounted app
 * root. `null` means the read could not confirm the stored value (a locked
 * keychain or a failed read), so the default is never read as an enabled
 * switch.
 */
async function liveActivityEnabled(): Promise<boolean | null> {
  const confirmed = await whenLiveActivityPreferenceLoaded();
  if (!confirmed) {
    return null;
  }
  return getLiveActivityEnabled();
}

/**
 * Answer through the shared flow. `runGlanceableApprove` classifies its own
 * failures; anything that still escapes is a failure the user can retry, never
 * a missing answer.
 */
async function approveResult(
  options: {
    aggregateTarget?: { kiloSessionId: string; permissionId: string };
    onAggregateMismatch?: () => void;
  } = {}
): Promise<GlanceableApproveResult> {
  try {
    return await runGlanceableApprove({ now: () => Date.now(), ...options });
  } catch {
    return { kind: 'retryable' };
  }
}

/**
 * Put the retryable failure line on the card, the surface the press came from.
 * A background press has no app on screen, so the toast below cannot be the
 * only feedback: the notice rides the next Live Activity update, exactly as the
 * Android notification carries it. Best effort — the toast and the recorded ask
 * still stand when the card cannot be updated.
 */
async function showApproveFailed(): Promise<void> {
  setGlanceableActionNotice(i18n.t(APPROVE_FAILED_KEY));
  try {
    await renderStoredSnapshotWithNotice({ skipRestore: true });
  } catch {
    // The next publish corrects the surface; the card keeps its actions.
  }
}

/**
 * Show the press on the card: Approve becomes a muted Approving… pill, and the
 * card hides an earlier failure line while the retry it asked for runs.
 * Best effort — the answer below still runs when the card cannot be updated.
 */
async function showApproving(): Promise<void> {
  setGlanceableActionApproving(true);
  try {
    await renderStoredSnapshotWithNotice({ skipRestore: true });
  } catch {
    // The answer still runs; the flag is cleared and re-rendered after it.
  }
}

function askMatchesAggregateTarget(
  ask: WaitingAsk,
  target: { kiloSessionId: string; permissionId: string }
): boolean {
  return (
    ask.kiloSessionId === target.kiloSessionId && ask.boundPermissionId === target.permissionId
  );
}

/**
 * Settle the record after a replaced request. A mismatch seen inside the
 * answer path, or a record that now names a different request, keeps the newer
 * ask; only a record still naming the tapped request is cleared.
 */
async function settleReplacedAsk(
  target: { kiloSessionId: string; permissionId: string },
  sawMismatch: () => boolean
): Promise<WaitingAsk | null> {
  if (sawMismatch()) {
    return null;
  }
  const current = await readWaitingAsk();
  if (current !== null && !askMatchesAggregateTarget(current, target)) {
    return current;
  }
  recordWaitingAsk(null);
  return null;
}

/**
 * Answer the recorded ask through the shared flow and drop the action once it
 * is answered. The record is captured before the flow runs, because a
 * successful answer clears it and its ids are what the republish below needs.
 *
 * The tap carries the opaque approval key of the request its button was drawn
 * for. The current ask must still name that exact request before anything is
 * shown or answered, and `runGlanceableApprove` re-verifies the same target
 * before submitting so a replacement cannot slip in between the two reads.
 */
async function approveFromCard(approvalKey: string): Promise<GlanceableInteractionOutcome> {
  // A press can launch this process in the background with no mounted app root,
  // so nothing else has applied the stored language yet — the same wait the
  // Android headless task performs before it translates. Every line this press
  // produces is translated below: the toast, the card's failure notice, and the
  // widget props the republish renders. Switching i18n first is what keeps them
  // in the user's language instead of English.
  // The language and the persisted glanceable are independent background
  // restores. The mirrored ask's cross-scope fence compares against the scope
  // key that restore fills: reading the ask before both settle would accept a
  // record left by a signed-out account or another organization and answer it.
  await Promise.all([applyStoredLanguage(), restorePersistedGlanceable()]);
  const ask = await readWaitingAsk();
  const boundPermissionId = ask?.boundPermissionId ?? null;
  const currentApprovalKey =
    ask !== null && boundPermissionId !== null
      ? await approvalKeyOf(ask.kiloSessionId, boundPermissionId)
      : null;
  if (ask === null || boundPermissionId === null || currentApprovalKey !== approvalKey) {
    // The card offers a request that is no longer the recorded ask. Refuse
    // without showing Approving…, answering, clearing the record, or acking;
    // redraw so the current ask can publish its own bound action.
    if (ask !== null) {
      await republishAnsweredAsk(ask, false);
    }
    return { kind: 'gone', replaced: true };
  }
  const aggregateTarget = {
    kiloSessionId: ask.kiloSessionId,
    permissionId: boundPermissionId,
  };
  // Set the flag synchronously, then let the optimistic render overlap the
  // answer request; it is awaited before any post-answer write so ActivityKit
  // updates stay ordered.
  const approvingRender = showApproving();
  let failureShown = false;
  let clearedShown = false;
  let aggregateMismatch = false;
  let republishAsk: WaitingAsk = ask;
  try {
    const result = await approveResult({
      aggregateTarget,
      onAggregateMismatch: () => {
        aggregateMismatch = true;
      },
    });
    await approvingRender;
    // The answer is in: the published states below no longer carry the pill.
    setGlanceableActionApproving(false);
    if (result.kind === 'retryable') {
      // The record stays, so the card keeps Approve for another tap. The toast
      // only reaches the user with the app up, so the card itself carries the
      // failure line as well.
      toast.error(i18n.t(APPROVE_FAILED_KEY));
      failureShown = true;
      await showApproveFailed();
      return result;
    }
    if (result.kind === 'locked') {
      // Biometric App Lock is enabled: nothing was answered. The finally block
      // clears the in-flight pill and redraws the card with Approve still in
      // place; there is no failure line and no republish to poll as answered.
      return result;
    }
    if (result.kind === 'gone') {
      if (result.replaced === true) {
        // A mid-flight replacement may have moved the record to a newer
        // request: keep that newer ask instead of wiping it, and redraw its
        // card. Only a record still naming the tapped request is cleared.
        const newer = await settleReplacedAsk(aggregateTarget, () => aggregateMismatch);
        if (newer !== null) {
          republishAsk = newer;
        }
      } else {
        // Answered elsewhere or no longer pending: dropping the record drops
        // the tap, the same way the Android headless task drops it.
        recordWaitingAsk(null);
      }
    }
    // Clear the pill on the card now rather than after the tray-refresh poll
    // loop, so the user sees the answered state immediately.
    clearedShown = true;
    try {
      await renderStoredSnapshotWithNotice({ skipRestore: true });
    } catch {
      // The next publish corrects the surface.
    }
    // The republish skips that session's stale tray row only for an ended
    // ask; a `none` outcome leaves the ask as it is, so re-selecting it
    // keeps the session the card names, and a replaced request leaves the
    // session waiting for the live one.
    await republishAnsweredAsk(
      republishAsk,
      result.kind === 'approved' || (result.kind === 'gone' && result.replaced !== true)
    );
    return result;
  } finally {
    // Every outcome — answered, gone, nothing to answer, failed, or a throw —
    // ends the in-flight pill. A failure already re-rendered with its line, and
    // cleared outcomes rendered before the tray poll; only a path that never
    // drew the cleared state (locked, or an escaping throw) redraws here.
    setGlanceableActionApproving(false);
    if (!failureShown && !clearedShown) {
      try {
        await renderStoredSnapshotWithNotice({ skipRestore: true });
      } catch {
        // The next publish corrects the surface.
      }
    }
  }
}

/**
 * Answer one session card's request. Every session card ends on an
 * organization switch, so the stored selection is the scope the card was
 * started in. An unreadable or unconfirmed scope is a failed press the user
 * can retry; a signed-out or blank user answers nothing.
 */
async function answerSessionCard(
  kiloSessionId: string,
  approvalKey: string
): Promise<GlanceableApproveResult> {
  try {
    // Both reads are independent and read-only: overlap the keychain round trips
    // while preserving the classification order below.
    const [scope, scopes] = await Promise.all([readSignedInScope(), readSessionCardScopes()]);
    if (scope.status === 'unavailable') {
      return { kind: 'retryable' };
    }
    if (scope.status !== 'known' || scope.userId.length === 0) {
      return { kind: 'none' };
    }
    if (scopes === null) {
      return { kind: 'retryable' };
    }
    if (
      !isSessionCardScopeCurrent(scopes.get(kiloSessionId), {
        userId: scope.userId,
        organizationId: scope.organizationId,
      })
    ) {
      return { kind: 'none' };
    }
    return await runGlanceableApprove({
      now: () => Date.now(),
      target: { kiloSessionId, organizationId: scope.organizationId, approvalKey },
    });
  } catch {
    return { kind: 'retryable' };
  }
}

/**
 * Answer the exact request one session card shows. The card names its session
 * and the approval key of that request; `runGlanceableApprove` revalidates the
 * key before it answers, so a stale or already-answered request is never
 * approved. The card shows Approving…, then drops Approve once the request is
 * answered or gone, or shows the failure line and keeps Approve for a retry.
 */
async function approveFromSessionCard(activity: SessionActivity): Promise<GlanceableApproveResult> {
  await applyStoredLanguage();
  const props = activity.getProps();
  const sessionId = props?.sessionId ?? '';
  const approvalKey = props?.approvalKey ?? '';
  if (sessionId.length === 0 || approvalKey.length === 0 || props?.awaitingPermission !== true) {
    return { kind: 'none' };
  }
  // The request itself is the press key, so a second tap while this one is in
  // flight is refused, and a later request starts from its own entry.
  const key = sessionCardPressKey(sessionId, approvalKey);
  const attempt = beginSessionCardPress(key);
  if (attempt === null) {
    return { kind: 'none' };
  }
  const optimistic = renderSessionCardPress(activity, key);
  const [result] = await Promise.all([answerSessionCard(sessionId, approvalKey), optimistic]);
  if (result.kind === 'retryable') {
    toast.error(i18n.t(APPROVE_FAILED_KEY));
    // The entry stays: the card keeps its failure line while this request is
    // the one it shows, and the next press replaces it with Approving…
    attempt.fail({ kind: 'approve-failed', notice: i18n.t(APPROVE_FAILED_KEY) });
    await renderSessionCardPress(activity, key);
    return result;
  }
  attempt.abandon();
  await renderSessionCardPress(activity, key, result.kind === 'approved' || result.kind === 'gone');
  return result;
}

/** Route one button press from the Live Activity. */
export async function handleGlanceableInteraction(
  event: UserInteractionEvent
): Promise<GlanceableInteractionOutcome> {
  // A session card press reports its own ActivityKit id, which no aggregate
  // instance carries, so one press is answered by exactly one of the two.
  const aggregate = isActiveAgentsLiveActivity(event.source);
  const sessionCard = aggregate ? null : findSessionCard(event.source);
  if (!aggregate && sessionCard === null) {
    return { kind: 'ignored' };
  }
  try {
    let aggregateApprovalKey: string | null = null;
    if (aggregate) {
      // The aggregate card's Approve names the exact request its button was
      // drawn for. A bare unbound target carries no request identity, so it
      // fails closed silently; a malformed `approve:` target is undeclared.
      if (event.target === GLANCEABLE_APPROVE_TARGET) {
        return { kind: 'none' };
      }
      if (!event.target.startsWith(GLANCEABLE_APPROVE_TARGET_PREFIX)) {
        return { kind: 'unhandled' };
      }
      aggregateApprovalKey = parseAggregateApproveTarget(event.target);
      if (aggregateApprovalKey === null) {
        return { kind: 'unhandled' };
      }
    } else if (event.target !== GLANCEABLE_APPROVE_TARGET) {
      return { kind: 'unhandled' };
    }
    const enabled = await liveActivityEnabled();
    if (enabled === null) {
      return { kind: 'retryable' };
    }
    if (!enabled) {
      return { kind: 'none' };
    }
    if (sessionCard === null) {
      if (aggregateApprovalKey === null) {
        return { kind: 'none' };
      }
      return await approveFromCard(aggregateApprovalKey);
    }
    return await approveFromSessionCard(sessionCard);
  } catch {
    // An escaping throw is a failed press, not a crash: the card keeps its
    // Approve, and the tap that failed is the tap the user can repeat.
    return { kind: 'retryable' };
  }
}
