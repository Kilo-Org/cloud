/* eslint-disable max-lines -- the widget entry point keeps its task handlers and scope subscriptions together. */
import { type TOptions } from 'i18next';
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
import { clearLockedSessionFollowsForTerminalEnd } from '@/lib/glanceable/locked-session-follows';
import { formatGlanceableCount } from '@/lib/glanceable/count-format';
import {
  getHomeWidgetDataForSnapshot,
  getLastHomeWidgetData,
  restoreHomeWidgetData,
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
  restorePersistedGlanceable,
} from '@/lib/glanceable/persist';
import { registerGlanceableSink } from '@/lib/glanceable/sink-registry';
import { getSurfaceExtras, setSurfaceExtras } from '@/lib/glanceable/surface-extras';
import { glanceableTranslate } from '@/lib/glanceable/translate';
import { runWidgetApprove } from '@/lib/glanceable/widget-actions';

import { renderActiveAgentsWidget, WIDGET_NAME } from './active-agents-widget';
import { getCurrentWidgetProps } from './widget-render';
import { androidSink, handleAppStateActive, refreshPostedCardAction } from './android-sink';
import { formatGlanceableAgo, formatGlanceableClock, isWidgetRtl } from './count-format';
import { getStoredWidgetSnapshot, isDeviceLocked, setWidgetSnapshot } from './live-update';
import {
  type AndroidWidgetProps,
  buildCurrentWidgetProps,
  buildGenericWidgetProps,
} from './widget-props';

// Register the Android sink at import time. The main-app import of the local
// live-update module loads this file, so the sink subscribes before any widget
// render. No React dependency here: the publisher is plain state.
registerGlanceableSink(androidSink);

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

// A sign-out, an account change, or a lost organization blanks every surface;
// the followed session notifications are not snapshot sinks, so they end here.
// A lock's saved follow records belong to the ending scope too, so they go too.
subscribeGlanceableTerminalEnd(() => {
  void clearLockedSessionFollowsForTerminalEnd();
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

function translate(key: string, options?: TOptions): string {
  return glanceableTranslate(key, options);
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
 * The one custom click action the widget emits; New agent and the body are
 * `OPEN_URI` deep links the host handles without JS.
 */
const APPROVE_CLICK_ACTION = 'approve';

/** Where an Approve with nothing to answer lands: the agents list the body tap opens. */
const OPEN_AGENTS_URI = 'kiloapp:///cloud/sessions';

/**
 * Run the in-place Approve and redraw the widget the user is looking at. The
 * request goes out with its progress line already drawn, and the redraw after
 * it re-reads native storage: a successful approve republishes the tray through
 * the sink, which writes the new snapshot there (see `runWidgetApprove`). A
 * custom clickAction itself never opens the app — it launches a headless task —
 * but an approve that cannot complete in place hands the user to the app
 * instead of dead-ending on the widget.
 */
async function handleWidgetApprove(
  task: Pick<WidgetTaskHandlerProps, 'renderWidget' | 'widgetInfo' | 'clickActionData'>,
  currentProps: () => AndroidWidgetProps
): Promise<void> {
  const { renderWidget, widgetInfo } = task;
  // A lock-screen tap must not run headless approval behind the keyguard. Hand
  // it to the app instead, without flashing the Approving state or settling on
  // a failure line; a host that cannot start the Activity stays settled.
  if (isDeviceLocked()) {
    try {
      await Linking.openURL(OPEN_AGENTS_URI);
    } catch {
      // A host that cannot start the Activity leaves the settled widget on
      // screen; the task itself must not fail on the open.
    }
    return;
  }
  const draw = () => {
    renderWidget(renderActiveAgentsWidget(currentProps(), widgetInfo, isWidgetRtl()));
  };
  setSurfaceExtras({ ...getSurfaceExtras(), actionFeedback: 'approving' });
  draw();
  const approvalKey = task.clickActionData?.approvalKey;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- untyped native click payload
  const result = await runWidgetApprove(typeof approvalKey === 'string' ? approvalKey : null);
  setSurfaceExtras({
    ...getSurfaceExtras(),
    // The failure line is Approve's own retry copy, and Approve stays offered;
    // the body tap still opens Kilo.
    actionFeedback: result.kind === 'failed' ? 'couldNotApprove' : null,
  });
  draw();
  refreshPostedCardAction();
  // Nothing to act on, the agent asked a free-form question the widget must
  // never invent an answer to, or Biometric App Lock requires authenticating in
  // the app: open the agents list. A failed call stays on the widget, whose
  // retry row and body tap remain offered.
  if (
    result.kind === 'none' ||
    result.kind === 'no-permission' ||
    result.kind === 'stale' ||
    result.kind === 'locked'
  ) {
    try {
      await Linking.openURL(OPEN_AGENTS_URI);
    } catch {
      // A host that cannot start the Activity leaves the settled widget on
      // screen; the task itself must not fail on the open.
    }
  }
}

/**
 * Redraw a placed widget. Registered from the app entry, which loads this
 * module only when a task fires: a widget redraw runs headless, so nothing
 * else has loaded the Android sink by then.
 */
export async function handleWidgetTask(task: WidgetTaskHandlerProps): Promise<void> {
  const { widgetInfo, renderWidget, widgetAction, clickAction } = task;

  await applyStoredLanguage();
  await restoreNativeHomeWidgetData();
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
  // The Home-only record is adopted for the signed-in scope only.
  const beforeRestore = getStoredWidgetSnapshot();
  if (beforeRestore !== null) {
    await restoreHomeWidgetData(await getAuthenticatedGlanceableScopeKey());
  }
  const stored = getStoredWidgetSnapshot();
  let snapshot = stored;
  let props =
    stored === null
      ? getCurrentWidgetProps()
      : buildCurrentWidgetProps(
          stored,
          translate,
          formatGlanceableCount,
          formatGlanceableAgo,
          formatGlanceableClock,
          getHomeWidgetDataForSnapshot(stored)
        );
  if (props === null) {
    // Migrate the existing mirror when this installation has no native snapshot
    // yet. The restore above already adopted the Home-only record for the
    // signed-in scope, and the mirror record is drawn on the same scope.
    await restorePersistedGlanceable();
    const restored = getGlanceableSnapshotForSignedInScope();
    if (restored !== null && getCurrentWidgetProps() === null) {
      setWidgetSnapshot(restored);
    }
    const live = getCurrentWidgetProps();
    if (live === null) {
      snapshot = restored;
      props =
        restored === null
          ? buildGenericWidgetProps(translate)
          : buildCurrentWidgetProps(
              restored,
              translate,
              formatGlanceableCount,
              formatGlanceableAgo,
              formatGlanceableClock,
              getHomeWidgetDataForSnapshot(restored)
            );
    } else {
      // A live publish during restoration owns the widget.
      snapshot = null;
      props = live;
    }
  }

  // Redraw from native storage, which is authoritative even when an obsolete
  // task was already queued. An in-place action republishes the tray through
  // the sink, which writes the new snapshot there, so the redraw after it shows
  // the new counts instead of the snapshot this task started with. `snapshot`
  // and `props` are the fallback when native storage holds nothing.
  const currentProps = (): AndroidWidgetProps => {
    const latest = getStoredWidgetSnapshot();
    if (latest !== null) {
      return buildCurrentWidgetProps(
        latest,
        translate,
        formatGlanceableCount,
        formatGlanceableAgo,
        formatGlanceableClock,
        getHomeWidgetDataForSnapshot(latest)
      );
    }
    // A live sink snapshot is rebuilt per draw so progress and failure feedback show.
    const live = getCurrentWidgetProps();
    if (live !== null) {
      return live;
    }
    return snapshot === null
      ? props
      : buildCurrentWidgetProps(
          snapshot,
          translate,
          formatGlanceableCount,
          formatGlanceableAgo,
          formatGlanceableClock,
          getHomeWidgetDataForSnapshot(snapshot)
        );
  };
  if (widgetAction === 'WIDGET_CLICK' && clickAction === APPROVE_CLICK_ACTION) {
    await handleWidgetApprove(task, currentProps);
    return;
  }
  renderWidget(renderActiveAgentsWidget(currentProps(), widgetInfo, isWidgetRtl()));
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
              ? buildGenericWidgetProps(key =>
                  translate(key === 'glanceable.signedOut' ? 'glanceable.privacy' : key)
                )
              : buildCurrentWidgetProps(
                  data.snapshot,
                  translate,
                  formatGlanceableCount,
                  formatGlanceableAgo,
                  formatGlanceableClock,
                  getHomeWidgetDataForSnapshot(data.snapshot)
                );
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
