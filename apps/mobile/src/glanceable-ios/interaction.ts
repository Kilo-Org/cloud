// `expo-widgets` is iOS-only by capability (WidgetKit/ActivityKit); the type is
// the press envelope the Live Activity's Approve arrives in.
import { type UserInteractionEvent } from 'expo-widgets';
import { Linking } from 'react-native';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { applyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
import { type GlanceableApproveResult, runGlanceableApprove } from '@/lib/glanceable/approve-ask';
import { restorePersistedGlanceable } from '@/lib/glanceable/persist';
import { republishAnsweredAsk } from '@/lib/glanceable/republish-ask';
import { readSignedInScope } from '@/lib/glanceable/scope';
import { readWaitingAsk, type WaitingAsk } from '@/lib/glanceable/waiting-ask';
import { launcherSessionUrl } from '@/lib/launcher-surfaces';
import {
  getLiveActivityEnabled,
  whenLiveActivityPreferenceLoaded,
} from '@/lib/hooks/use-live-activity-preference';

import { getActiveAgentsLiveActivity, LIVE_ACTIVITY_NAME } from './active-agents-live-activity';
import {
  type AggregateApproveTarget,
  GLANCEABLE_APPROVE_TARGET,
  parseAggregateApproveTarget,
} from './approve-target';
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
 * `handleGlanceableInteraction`. The aggregate card shows only counts, so its
 * press opens the waiting session in the app for informed review instead of
 * approving headlessly; its body opens the agents list on its own deep link. A
 * session card's Approve answers the request that card shows; its body and its
 * Open control open that session by deep link.
 */

/** The Approve target the layout's button carries. */
export { GLANCEABLE_APPROVE_TARGET };

function askMatchesAggregateTarget(ask: WaitingAsk, target: AggregateApproveTarget): boolean {
  return (
    ask.kiloSessionId === target.kiloSessionId && ask.boundPermissionId === target.permissionId
  );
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
 * Route an aggregate-card press into the app. The card never displays the
 * waiting session or command, so it opens that session for informed review and
 * confirmation instead of approving headlessly. A mismatched record is redrawn
 * without opening the wrong session.
 */
async function approveFromCard(
  aggregateTarget: AggregateApproveTarget
): Promise<GlanceableInteractionOutcome> {
  // The language and the persisted glanceable are independent background
  // restores. The mirrored ask's cross-scope fence compares against the scope
  // key that restore fills: reading the ask before both settle would accept a
  // record left by a signed-out account or another organization and open it.
  await Promise.all([applyStoredLanguage(), restorePersistedGlanceable()]);
  const ask = await readWaitingAsk();
  if (ask === null) {
    return { kind: 'none' };
  }
  if (!askMatchesAggregateTarget(ask, aggregateTarget)) {
    // The recorded ask is no longer the request this tap was shown for.
    // Redraw the current card without approving, clearing or opening it.
    await republishAnsweredAsk(ask, false);
    return { kind: 'gone', replaced: true };
  }
  try {
    await Linking.openURL(launcherSessionUrl(ask.kiloSessionId));
  } catch {
    // A host that cannot bring the app up leaves the card in place; the ask is
    // unchanged for the next tap or in-app review.
  }
  return { kind: 'none' };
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
    if (sessionCard !== null) {
      if (event.target !== GLANCEABLE_APPROVE_TARGET) {
        return { kind: 'unhandled' };
      }
      const enabled = await liveActivityEnabled();
      if (enabled === null) {
        return { kind: 'retryable' };
      }
      if (!enabled) {
        return { kind: 'none' };
      }
      return await approveFromSessionCard(sessionCard);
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
