import { AppState, Platform } from 'react-native';

// iOS-only by capability: the press subscription below reaches the Live
// Activity through `expo-widgets` (WidgetKit/ActivityKit), which has no Android
// implementation. Android registers its own Live Update sink in
// `src/glanceable-android/register.ts`.
import { addUserInteractionListener } from 'expo-widgets';

import { i18n } from '@/i18n';
import { subscribeGlanceableTerminalEnd } from '@/lib/glanceable/cleanup';
import {
  getGlanceableDelivery,
  guardSink,
  registerGlanceableSink,
} from '@/lib/glanceable/sink-registry';
import {
  recoverGlanceableActivityKit,
  replayGlanceableLiveActivity,
} from '@/lib/glanceable/activity-kit-prompt';
import {
  getLiveActivityEnabled,
  getNotificationPermissionGranted,
  subscribeLiveActivityEnabled,
  subscribeNotificationPermissionGranted,
} from '@/lib/glanceable/live-activity-switch';

import { adoptPushStartedActivity, restoreStoredSessionCards } from './adopt-activity';
import { refreshActiveAgentsLiveActivityCopy } from './active-agents-live-activity';
import { refreshActiveAgentsWidgetCopy } from './active-agents-widget';
import { handleGlanceableInteraction } from './interaction';
import { iosSink, republishAggregateCard, sweepStrayActivities } from './ios-sink';
import { endAllSessionCards, subscribeSessionFollows } from './session-follow';
import { refreshSessionLiveActivityCopy } from './session-live-activity';
import { invalidateLiveActivitiesSystemSwitchCache } from './system-switch';
import { registerWidgetActionHandling } from './widget-actions';
import { ensureWidgetLogo } from './widget-logo';

type InteractionSubscription = ReturnType<typeof addUserInteractionListener>;

/**
 * The one press subscription for this process lifetime, and the one owner of
 * the Live Activity's `approve` and `open` targets.
 *
 * expo-widgets attaches its native `NotificationCenter` observer when the first
 * JS listener subscribes and detaches it when the last one leaves
 * (`WidgetsModule.OnStartObserving`), so the handle is held in module scope
 * rather than dropped at the call site.
 *
 * The Lock Screen card and its Apple Watch mirror report the same `approve`
 * target, so a second listener for that target would run two answer flows for
 * one press; `handleGlanceableInteraction` owns both targets alone. It answers
 * through the recorded ask (`runGlanceableApprove`), which is also what gates
 * the control (`canApprove`), so the press and the button can never disagree.
 */
let interactionSubscription: InteractionSubscription | null = null;

/** Subscribe once; a second call is a no-op. */
function subscribeToInteractions(): void {
  if (interactionSubscription !== null) {
    return;
  }
  interactionSubscription = addUserInteractionListener(event => {
    // The press is answered in the background too, where a rejected promise has
    // nowhere to surface; the handler classifies its own failures.
    void handleGlanceableInteraction(event);
  });
}

if (Platform.OS === 'ios') {
  // Subscribe before anything slower below: a press only reaches JavaScript
  // while the native observer is attached, and the observer is attached from
  // this subscription.
  subscribeToInteractions();
  refreshActiveAgentsLiveActivityCopy();
  refreshSessionLiveActivityCopy();

  // Registers the iOS Live Activity and widget sink at import time. The root
  // layout mounts this file after module evaluation on iOS; Android owns
  // glanceable-android/register. Never create a React dependency here: the
  // publisher is plain state, and widgets get translated copy through the sink,
  // not through a mounted component tree.
  registerGlanceableSink(iosSink);

  // Widget App Intent buttons: the live subscription answers a press while this
  // process is up, and the launch sweep picks up a press that patched the
  // timeline before JS subscribed. Its listener filters on the Home Screen
  // widget's press marker, while the subscription above owns the Live Activity's
  // `approve` and `open` targets, so a press is answered by exactly one of them.
  registerWidgetActionHandling();

  // Copy the Kilo mark and its monochrome glyph into the shared app group so
  // the widget extension can read them. Fire and forget: it lands long before
  // the first snapshot arrives, and a failure only costs the logo.
  void ensureWidgetLogo();

  // The widget gallery shows the approved Needs input layouts with sample
  // agents; this writes that preview in the language i18n holds now, and the
  // language listener below re-writes it once the stored language applies.
  refreshActiveAgentsWidgetCopy();

  // Claim a card raised by a push-to-start before anything else runs. iOS grants
  // this process background run time for exactly that, and the server cannot
  // update or end the card until its update token arrives.
  void adoptPushStartedActivity();

  // A card outlives the process that raised it, so a session that ends while
  // the app is suspended leaves it on the Lock Screen at its frozen counts.
  // The publisher only publishes when a snapshot changes; a foreground with no
  // change would never read native truth. Sweep it here, the way the Android
  // sink's own foreground hook retries its surface.
  AppState.addEventListener('change', state => {
    if (state === 'active') {
      // The system switch can change in Settings while the app is away, so
      // drop the cached answer before any foreground path reads it again.
      invalidateLiveActivitiesSystemSwitchCache();
      // Clear a latch recorded while the system Live Activities switch was off
      // before the sweep reads it: the user can return from Settings on any
      // route, not only the Agents tab, and a latched sink would deny every
      // start and sweep until that tab is focused again.
      void (async () => {
        await recoverGlanceableActivityKit();
        sweepStrayActivities();
      })();
      // Followed cards can end or change by push while the app is away, and a
      // token registration that failed retries here.
      void restoreStoredSessionCards();
    }
  });

  // The aggregate card counts only the sessions this device does not follow,
  // so a follow or an unfollow re-renders it from the last snapshot — and an
  // unfollow raises it again when the reduced card becomes startable, because
  // no tray update follows a follow change that changes nothing else.
  subscribeSessionFollows(() => {
    guardSink('follow_publish', () => {
      republishAggregateCard();
    });
  });

  // Sign-out, an account change, an organization switch, and a lost
  // organization end every followed session card at once. The terminal blank
  // retires the whole token scope first, session card tokens included.
  subscribeGlanceableTerminalEnd(endAllSessionCards);

  // The layouts bake their copy in at import, when i18n still holds English: the
  // stored language is applied a few ticks later. Re-bake on every language
  // change so both Live Activities and the widget gallery placeholder follow
  // the user's language.
  i18n.on('languageChanged', () => {
    refreshActiveAgentsLiveActivityCopy();
    refreshSessionLiveActivityCopy();
    refreshActiveAgentsWidgetCopy();
  });

  // Turning the in-app switch off must clear the activity already on the Lock
  // Screen, not just stop the next start. `startOrUpdate` holds the guard for
  // everything after this.
  let liveActivityAllowed = getLiveActivityEnabled();
  subscribeLiveActivityEnabled(() => {
    const next = getLiveActivityEnabled();
    if (liveActivityAllowed && !next) {
      iosSink.endImmediate();
      // `endImmediate` retires only the activity tokens. The push-to-start
      // subscription outlives them, so a remote start would still reach a
      // switched-off surface. `canRegisterActivityTokenKind` keeps it retired
      // until the switch returns. The scope cleanup also reads every session
      // card's token, so it runs before those cards end.
      getGlanceableDelivery().cleanupTokens('scope');
      endAllSessionCards();
    }
    liveActivityAllowed = next;
  });

  // The sink starts no card before the user grants notification permission
  // (see `startCard`). Work that was live at the grant starts its card now.
  subscribeNotificationPermissionGranted(() => {
    if (getNotificationPermissionGranted()) {
      void replayGlanceableLiveActivity();
    }
  });
}
