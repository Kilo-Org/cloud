import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { AppState, Linking } from 'react-native';
import {
  getWidgetInfo,
  requestWidgetUpdateById,
  type WidgetTaskHandlerProps,
} from 'react-native-android-widget';
import { z } from 'zod';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { applyStoredLanguage } from '@/lib/glanceable/apply-stored-language';
import { getTerminalBlankEpoch, subscribeGlanceableTerminalEnd } from '@/lib/glanceable/cleanup';
import { formatGlanceableCount } from '@/lib/glanceable/count-format';
import {
  applyHomeWidgetDataRestore,
  getHomeWidgetDataForSnapshot,
  getLastHomeWidgetData,
  readHomeWidgetDataForRestore,
  shouldReadHomeWidgetDataForRestore,
} from '@/lib/glanceable/home-widget-data';
import {
  applyHomeWidgetResponse,
  restoreNativeHomeWidgetData,
} from '@/lib/glanceable/home-widget-native-response';
import { HomeWidgetRefresh } from '@/lib/glanceable/home-widget-refresh';
import {
  getLiveActivityEnabled,
  subscribeLiveActivityEnabled,
} from '@/lib/glanceable/live-activity-switch';
import {
  getAuthenticatedGlanceableScopeKey,
  getGlanceableSnapshotForSignedInScope,
  persistGlanceableSink,
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import { registerGlanceableSink } from '@/lib/glanceable/sink-registry';
import { glanceableTranslate } from '@/lib/glanceable/translate';
import { LAUNCHER_SESSION_URL_PREFIX } from '@/lib/launcher-surfaces';

import { renderActiveAgentsWidget, WIDGET_NAME } from './active-agents-widget';
import { androidSink, handleAppStateActive } from './android-sink';
import { formatGlanceableClock, isWidgetRtl } from './count-format';
import { getStoredWidgetSnapshot, setWidgetSnapshot } from './live-update';
import {
  type AndroidWidgetProps,
  buildCurrentWidgetProps,
  buildGenericWidgetProps,
} from './widget-props';

// Register the Android sink and persist mirror at import time: headless refresh
// skips the foreground graph, so terminal responses still reach the persist sink.
registerGlanceableSink(androidSink);
registerGlanceableSink(persistGlanceableSink);

/**
 * The two session-follow entries this file calls. The module loads on demand:
 * a widget redraw must not carry the notification graph.
 */
type SessionFollowLazy = { endAllSessionCards: () => void };

type SessionFollowStorageLazy = { restoreFollowedSessionCardsFromStorage: () => Promise<boolean> };

function sessionFollow(): SessionFollowLazy {
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
  return require('./session-follow') as SessionFollowLazy;
}

function sessionFollowStorage(): SessionFollowStorageLazy {
  // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
  return require('./session-follow-storage') as SessionFollowStorageLazy;
}

// A sign-out, an account change, or a privacy lock blanks every surface; the
// followed session notifications are not snapshot sinks, so they end here.
subscribeGlanceableTerminalEnd(() => {
  sessionFollow().endAllSessionCards();
});

// A Live Update the permission blocked starts once the user grants it, which
// can happen in Settings while the app is away.
AppState.addEventListener('change', state => {
  if (state === 'active') {
    void handleAppStateActive();
    // Rebuild the followed session notifications from native truth: a push may
    // have updated them while no process ran, and a dismissal the receiver
    // missed leaves a stored card for a session the app no longer follows.
    // Loaded here for the same reason as the terminal end above.
    void sessionFollowStorage().restoreFollowedSessionCardsFromStorage();
  }
});

if (AppState.currentState === 'active') {
  void sessionFollowStorage().restoreFollowedSessionCardsFromStorage();
}

// Turning the in-app switch off must clear the Live Update already in the
// shade, not just stop the next start. `startOrUpdate` holds the guard for
// everything after this.
let liveUpdateAllowed = getLiveActivityEnabled();
subscribeLiveActivityEnabled(() => {
  const next = getLiveActivityEnabled();
  if (liveUpdateAllowed && !next) {
    androidSink.endImmediate();
    // The switch off ends every followed session too, and deletes their rows
    // (spec "Android: updates and ending" rule 4).
    sessionFollow().endAllSessionCards();
  }
  liveUpdateAllowed = next;
});

const translate = glanceableTranslate;

function buildPropsForSnapshot(snapshot: GlanceableAgentsSnapshot): AndroidWidgetProps {
  return buildCurrentWidgetProps(
    snapshot,
    translate,
    formatGlanceableCount,
    formatGlanceableClock,
    getHomeWidgetDataForSnapshot(snapshot)
  );
}

/** Native storage is authoritative; Home-only data covers an empty native widget. */
function currentWidgetSnapshot(): GlanceableAgentsSnapshot | null {
  return getStoredWidgetSnapshot() ?? getLastHomeWidgetData()?.snapshot ?? null;
}

/**
 * Switch i18n to the user's language before a headless render or press.
 *
 * A widget redraw and the notification's Approve both run as headless JS tasks
 * with no Activity, so the app's root never mounts and nothing else applies the
 * language — without this the placed widget renders English whatever the user
 * chose. Exported because the headless approve task runs the same way and must
 * speak one language with it; the language step itself is `applyStoredLanguage`,
 * the same one `handleWidgetTask` takes.
 */
export async function applyWidgetLanguage(): Promise<void> {
  await applyStoredLanguage();
}

/**
 * A cached widget view can still dispatch the retired one-tap approve click
 * action. Treat it as an ordinary tap on the widget: redraw without an approve
 * control and open the app so the user can review the request there.
 */
const LEGACY_APPROVE_CLICK_ACTION = 'approve';

/** Where the retired approve action and the body tap land: the agents list. */
const OPEN_AGENTS_URI = LAUNCHER_SESSION_URL_PREFIX;

/**
 * Redraw a placed widget. Registered from the app entry, which loads this
 * module only when a task fires: a widget redraw runs headless, so nothing
 * else has loaded the Android sink by then.
 */
export async function handleWidgetTask(task: WidgetTaskHandlerProps): Promise<void> {
  const { widgetInfo, renderWidget, widgetAction, clickAction } = task;

  // Language, native data, the signed-in scope, and the persisted Home mirror
  // are independent cold-start reads: start them together before awaiting any
  // so their storage round trips overlap instead of running in a waterfall.
  const languageReady = applyStoredLanguage();
  const nativeDataReady = restoreNativeHomeWidgetData();
  const beforeRestore = getStoredWidgetSnapshot();
  const scopeKeyReady =
    beforeRestore !== null && widgetAction !== 'WIDGET_DELETED'
      ? getAuthenticatedGlanceableScopeKey()
      : null;
  const homeRestore =
    beforeRestore !== null &&
    widgetAction !== 'WIDGET_DELETED' &&
    shouldReadHomeWidgetDataForRestore()
      ? readHomeWidgetDataForRestore()
      : null;

  await languageReady;
  await nativeDataReady;
  if (
    widgetAction === 'WIDGET_ADDED' ||
    widgetAction === 'WIDGET_DELETED' ||
    widgetAction === 'WIDGET_RESIZED'
  ) {
    await HomeWidgetRefresh?.widgetsChanged();
  }
  if (widgetAction === 'WIDGET_DELETED') {
    return;
  }

  // Re-read native storage even in a live process. An old alarm can already have
  // queued this task when newer work or a privacy blank replaces its deadline.
  // The Home-only record is adopted for the signed-in scope only, after native
  // restoration has settled so native data wins when both exist.
  if (beforeRestore !== null && scopeKeyReady !== null && homeRestore !== null) {
    await applyHomeWidgetDataRestore(await scopeKeyReady, homeRestore);
  }
  // An authoritative re-read after restoration also catches a snapshot published
  // while the cold-start reads were in flight.
  const stored = getStoredWidgetSnapshot();
  let props: AndroidWidgetProps | null = null;
  if (stored !== null) {
    props = buildPropsForSnapshot(stored);
  } else {
    const homeSnapshot = getLastHomeWidgetData()?.snapshot ?? null;
    if (homeSnapshot !== null) {
      props = buildPropsForSnapshot(homeSnapshot);
    }
  }
  if (props === null) {
    // Migrate the existing mirror when this installation has no native snapshot
    // yet. The restore above already adopted the Home-only record for the
    // signed-in scope, and the mirror record is drawn on the same scope.
    await restorePersistedGlanceable();
    const restored = getGlanceableSnapshotForSignedInScope();
    const liveSnapshot = currentWidgetSnapshot();
    if (liveSnapshot !== null) {
      // A live publish during restoration owns the widget.
      props = buildPropsForSnapshot(liveSnapshot);
    } else if (restored !== null) {
      setWidgetSnapshot(restored);
      props = buildPropsForSnapshot(restored);
    } else {
      props = buildGenericWidgetProps(translate);
    }
  }

  renderWidget(renderActiveAgentsWidget(props, widgetInfo, isWidgetRtl()));
  if (widgetAction === 'WIDGET_CLICK' && clickAction === LEGACY_APPROVE_CLICK_ACTION) {
    try {
      await Linking.openURL(OPEN_AGENTS_URI);
    } catch {
      // A host that cannot start the Activity leaves the settled widget on
      // screen; the task itself must not fail on the open.
    }
  }
}

/** The WorkManager payload; `response` stays raw for `applyHomeWidgetResponse` to decode. */
const homeWidgetRefreshPayloadSchema = z.looseObject({
  scopeKey: z.string(),
  accountEpoch: z.number(),
  generation: z.string(),
});

/** WorkManager delivers authorized Home-only data without starting an ongoing notification. */
export async function handleHomeWidgetRefresh(rawPayload: unknown): Promise<void> {
  const parsed = homeWidgetRefreshPayloadSchema.safeParse(rawPayload);
  if (!parsed.success || HomeWidgetRefresh === null) {
    return;
  }
  const payload = parsed.data;
  const context = {
    scopeKey: payload.scopeKey,
    accountEpoch: payload.accountEpoch,
    generation: payload.generation,
  };
  const terminal = payload.terminal === 'privacy';
  if (!terminal && !('response' in payload)) {
    return;
  }
  const response = terminal ? { terminal: 'privacy' } : payload.response;
  if (!(await applyHomeWidgetResponse(response, context))) {
    return;
  }
  const authEpoch = currentAuthEpoch();
  const blankEpoch = getTerminalBlankEpoch();
  await applyStoredLanguage();
  const data = getLastHomeWidgetData();
  if (!terminal && data === null) {
    return;
  }
  const widgets = await getWidgetInfo(WIDGET_NAME);
  if (widgets.length === 0) {
    await HomeWidgetRefresh.widgetsChanged();
    return;
  }
  for (const widget of widgets) {
    if (
      currentAuthEpoch() !== authEpoch ||
      getTerminalBlankEpoch() !== blankEpoch ||
      // eslint-disable-next-line no-await-in-loop -- each widget re-checks the native generation before its own redraw
      !(await HomeWidgetRefresh.isCurrent(
        context.scopeKey,
        context.accountEpoch,
        context.generation
      ))
    ) {
      return;
    }
    let superseded = false;
    try {
      // eslint-disable-next-line no-await-in-loop -- widgets redraw one at a time so a superseded refresh stops the rest
      await requestWidgetUpdateById({
        widgetName: WIDGET_NAME,
        widgetId: widget.widgetId,
        renderWidget: async info => {
          if (
            !(await HomeWidgetRefresh?.isCurrent(
              context.scopeKey,
              context.accountEpoch,
              context.generation
            )) ||
            currentAuthEpoch() !== authEpoch ||
            getTerminalBlankEpoch() !== blankEpoch
          ) {
            superseded = true;
            throw new Error('Home widget refresh superseded');
          }
          const props =
            terminal || data === null
              ? buildGenericWidgetProps(translate, 'privacy')
              : buildPropsForSnapshot(data.snapshot);
          return renderActiveAgentsWidget(props, info, isWidgetRtl());
        },
      });
    } catch (error) {
      // oxlint-disable-next-line typescript-eslint/no-unnecessary-condition -- the renderWidget closure sets `superseded` before this catch can run
      if (!superseded) {
        throw error;
      }
      return;
    }
  }
}
