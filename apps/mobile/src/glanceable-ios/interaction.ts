// `expo-widgets` is iOS-only by capability (WidgetKit/ActivityKit); the type is
// the press envelope the Live Activity's Approve arrives in.
import { type UserInteractionEvent } from 'expo-widgets';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { applyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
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
  type AggregateApproveTarget,
  GLANCEABLE_APPROVE_TARGET,
  parseAggregateApproveTarget,
  parseSessionApproveTarget,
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

function askMatchesAggregateTarget(ask: WaitingAsk, target: AggregateApproveTarget): boolean {
  return (
    ask.kiloSessionId === target.kiloSessionId && ask.boundPermissionId === target.permissionId
  );
}

/**
 * Settle the record after a replaced request. A mismatch seen inside the
 * shared flow, or a record that now names a different request, keeps the newer
 * ask; only a record still naming the tapped request is cleared.
 */
async function settleReplacedAsk(
  aggregateTarget: AggregateApproveTarget,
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
  aggregateTarget: AggregateApproveTarget,
  onAggregateMismatch: () => void
): Promise<GlanceableApproveResult> {
  try {
    return await runGlanceableApprove({
      now: () => Date.now(),
      aggregateTarget: {
        kiloSessionId: aggregateTarget.kiloSessionId,
        permissionId: aggregateTarget.permissionId,
      },
      onAggregateMismatch,
    });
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

/**
 * Answer the recorded ask through the shared flow and drop the action once it
 * is answered. The record is captured before the flow runs, because a
 * successful answer clears it and its ids are what the republish below needs.
 */
async function approveFromCard(
  aggregateTarget: AggregateApproveTarget
): Promise<GlanceableInteractionOutcome> {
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
  let ask = await readWaitingAsk();
  if (ask === null) {
    return { kind: 'none' };
  }
  if (!askMatchesAggregateTarget(ask, aggregateTarget)) {
    // The recorded ask is no longer the request this tap was shown for.
    // Redraw the current card without answering, clearing or acking it.
    await republishAnsweredAsk(ask, false);
    return { kind: 'gone', replaced: true };
  }
  // Set the flag synchronously, then let the optimistic render overlap the
  // answer request; it is awaited before any post-answer write so ActivityKit
  // updates stay ordered.
  const approvingRender = showApproving();
  const aggregateMismatch = { value: false };
  let failureShown = false;
  let clearedShown = false;
  try {
    const result = await approveResult(aggregateTarget, () => {
      aggregateMismatch.value = true;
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
        // A mid-flight replacement moves the recorded ask to a newer request;
        // keep that newer record instead of wiping it, and redraw its card.
        const newer = await settleReplacedAsk(aggregateTarget, () => aggregateMismatch.value);
        if (newer !== null) {
          ask = newer;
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
      ask,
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
 * The session and approval key a card still shows, or null when the card no
 * longer matches the immutable request identity the press carried. Read from
 * the live ActivityKit props, which a newer push or tray update can replace
 * at any time.
 */
function matchingSessionCardRequest(
  activity: SessionActivity,
  boundApprovalKey: string
): { sessionId: string } | null {
  const props = activity.getProps();
  const sessionId = props?.sessionId ?? '';
  if (
    sessionId.length === 0 ||
    props?.awaitingPermission !== true ||
    props.approvalKey !== boundApprovalKey
  ) {
    return null;
  }
  return { sessionId };
}

/**
 * Answer the exact request one session card shows. The card names its session
 * and the approval key of that request; `runGlanceableApprove` revalidates the
 * key before it answers, so a stale or already-answered request is never
 * approved. The card shows Approving…, then drops Approve once the request is
 * answered or gone, or shows the failure line and keeps Approve for a retry.
 */
async function approveFromSessionCard(
  activity: SessionActivity,
  boundApprovalKey: string
): Promise<GlanceableApproveResult> {
  await applyStoredLanguage();
  const matched = matchingSessionCardRequest(activity, boundApprovalKey);
  if (matched === null) {
    return { kind: 'none' };
  }
  const { sessionId } = matched;
  // The request itself is the press key, so a second tap while this one is in
  // flight is refused, and a later request starts from its own entry.
  const key = sessionCardPressKey(sessionId, boundApprovalKey);
  const attempt = beginSessionCardPress(key);
  if (attempt === null) {
    return { kind: 'none' };
  }
  const optimistic = renderSessionCardPress(activity, key);
  const [result] = await Promise.all([answerSessionCard(sessionId, boundApprovalKey), optimistic]);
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
    if (sessionCard !== null) {
      const boundApprovalKey = parseSessionApproveTarget(event.target);
      if (boundApprovalKey === null) {
        return { kind: 'unhandled' };
      }
      // Refuse a tap for a request the card no longer shows before reading the
      // switch; the props are re-checked after the language restore below.
      if (matchingSessionCardRequest(sessionCard, boundApprovalKey) === null) {
        return { kind: 'none' };
      }
      const enabled = await liveActivityEnabled();
      if (enabled === null) {
        return { kind: 'retryable' };
      }
      if (!enabled) {
        return { kind: 'none' };
      }
      return await approveFromSessionCard(sessionCard, boundApprovalKey);
    }
    if (event.target === GLANCEABLE_APPROVE_TARGET) {
      // The bare legacy target names no request; refuse it on the aggregate
      // card instead of answering whatever ask happens to be recorded.
      return { kind: 'none' };
    }
    const aggregateTarget = parseAggregateApproveTarget(event.target);
    if (aggregateTarget === null) {
      return { kind: 'unhandled' };
    }
    const enabled = await liveActivityEnabled();
    if (enabled === null) {
      return { kind: 'retryable' };
    }
    if (!enabled) {
      return { kind: 'none' };
    }
    return await approveFromCard(aggregateTarget);
  } catch {
    // An escaping throw is a failed press, not a crash: the card keeps its
    // Approve, and the tap that failed is the tap the user can repeat.
    return { kind: 'retryable' };
  }
}
