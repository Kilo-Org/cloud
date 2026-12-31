import { addUserInteractionListener, type UserInteractionEvent } from 'expo-widgets';
import { Linking } from 'react-native';

import { i18n } from '@/i18n';
import { getHomeWidgetDataForSnapshot } from '@/lib/glanceable/home-widget-data';
import { getGlanceableSnapshotForSignedInScope } from '@/lib/glanceable/persist';
import { getSurfaceExtras, setSurfaceExtras } from '@/lib/glanceable/surface-extras';
import { runWidgetApprove } from '@/lib/glanceable/widget-actions';
import { LAUNCHER_NEW_AGENT_URL, LAUNCHER_SESSION_URL_PREFIX } from '@/lib/launcher-surfaces';

import HOME_WIDGET_CONTRACT from '../../plugins/home-widget-contract.json';
import { ActiveAgentsWidget, WIDGET_NAME, type WidgetProps } from './active-agents-widget';
import {
  buildGlanceableViewProps,
  type GlanceableWidgetAction,
  toWidgetProps,
  widgetTimelineFrames,
} from './view-props';

/**
 * Handling for the widget's App Intent buttons.
 *
 * Two paths, because the intent runs before this process may have JS alive:
 *
 * 1. Live — subscribe to `onExpoWidgetsUserInteraction` at app start. The
 *    intent has already merged the press marker (`pendingAction`) into the
 *    pressed entry's props before the notification arrives, so the marker
 *    itself maps the event's `source`/`target` to the action to run.
 * 2. Sweep — on app launch and on every foreground of the agents tab, read the
 *    stored timeline and run any entry whose props carry the marker. This
 *    covers a cold start, where the intent patched the marker long before JS
 *    subscribed.
 *
 * Both intents foreground the app (`openAppWhenRun`), so either path can
 * receive the same press first.
 *
 * Both paths funnel through one sweep that clears the marker from the timeline
 * before invoking the action, so a crash mid-action — or the foreground sweep
 * racing a live listener — can never run the same press twice.
 *
 * A press also reloads the widget, and the extension's rebuild replaces the
 * timeline from the server presentation before a cold launch's JS may have
 * booted. The extension therefore re-attaches the pressed marker to the rebuilt
 * timeline while it is younger than `PENDING_ACTION_TTL_MS`, keeping the
 * `pendingActionAt` the press recorded. The sweep strips that time along with
 * the marker, which is what tells the extension to stop carrying the press.
 */

/**
 * How long a press marker stays live.
 *
 * A press triggers a widget reload, and the extension's rebuild replaces the
 * timeline from the server presentation before a cold launch's JavaScript has
 * booted. The extension re-attaches a pressed marker to the rebuilt timeline
 * for this long (`HomeWidgetContract.pendingActionTTL`) so the launch sweep
 * still finds it; past it the extension stops carrying the marker, and this
 * read refuses one that somehow survived. Either way a press from an earlier
 * session can never fire.
 */
export const PENDING_ACTION_TTL_MS = HOME_WIDGET_CONTRACT.press.ttlMs;

const PRESS_KEYS = HOME_WIDGET_CONTRACT.press.keys;
const PRESS_ACTIONS = HOME_WIDGET_CONTRACT.press.actions;

function pressActionOf(props: WidgetProps | null | undefined): string | undefined {
  const value: unknown = props?.[PRESS_KEYS.action as keyof WidgetProps];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- widget props come from stored JSON, not a statically typed boundary
  return typeof value === 'string' ? value : undefined;
}

function pressApprovalKeyOf(props: WidgetProps | null | undefined): string | null {
  const value: unknown = props?.[PRESS_KEYS.approval as keyof WidgetProps];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- widget props come from stored JSON, not a statically typed boundary
  return typeof value === 'string' ? value : null;
}

function pressActionAtOf(props: WidgetProps | null | undefined): number | undefined {
  const value: unknown = props?.[PRESS_KEYS.at as keyof WidgetProps];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- widget props come from stored JSON, not a statically typed boundary
  return typeof value === 'number' ? value : undefined;
}

/**
 * Read the press marker out of a timeline entry's props, if one is pending and
 * still within its TTL. A marker with no recorded time was read before any
 * rebuild carried it, so it is never refused for age; `null` reads as fresh so
 * malformed stored data can never silently drop a real press.
 */
export function pendingActionOf(
  props: WidgetProps | null | undefined,
  now = Date.now()
): GlanceableWidgetAction | null {
  const pendingAction = pressActionOf(props);
  if (pendingAction !== PRESS_ACTIONS.approve && pendingAction !== PRESS_ACTIONS.newAgent) {
    return null;
  }
  const carriedAt = pressActionAtOf(props) ?? now;
  return now - carriedAt > PENDING_ACTION_TTL_MS ? null : (pendingAction as GlanceableWidgetAction);
}

/**
 * The pressed entry's props without the marker — the action, the approval key
 * and the time the extension recorded — in the form the timeline stores. This
 * write is the explicit clear: once it lands, the extension finds no marker to
 * carry forward and the press can never run twice.
 */
function stripPendingAction(props: WidgetProps | null | undefined): WidgetProps {
  const markerKeys = new Set(Object.values(PRESS_KEYS));
  const entries = props ? Object.entries(props) : [];
  return Object.fromEntries(entries.filter(([key]) => !markerKeys.has(key))) as WidgetProps;
}

/**
 * The press time survives a timeline rebuild and distinguishes a second tap
 * on the same entry. Legacy markers without a time use the entry date.
 */
type PressedEntry = {
  date: number;
  pressedAt: number | undefined;
  action: GlanceableWidgetAction;
  approvalKey: string | null;
};

function samePress(a: PressedEntry, b: PressedEntry): boolean {
  return (
    a.action === b.action &&
    a.approvalKey === b.approvalKey &&
    a.pressedAt === b.pressedAt &&
    (a.pressedAt !== undefined || a.date === b.date)
  );
}

/**
 * The pressed entry a user-interaction event maps to, or null when the event
 * belongs to another surface or no entry still carries a marker.
 */
function pressedEntryForEvent(
  event: Pick<UserInteractionEvent, 'source'>,
  timeline: readonly { date?: Date; props: WidgetProps | null | undefined }[]
): PressedEntry | null {
  // A Live Activity button or another widget kind reports its own source; only
  // this widget's press markers are ours to run.
  if (event.source !== WIDGET_NAME) {
    return null;
  }
  for (const entry of timeline) {
    const action = pendingActionOf(entry.props);
    if (action !== null) {
      // A timeline read always carries the entry's date; the fallback keeps a
      // hand-built entry from a caller out of the key, and no production read
      // reaches it.
      return {
        date: entry.date?.getTime() ?? 0,
        pressedAt: pressActionAtOf(entry.props),
        action,
        approvalKey: pressApprovalKeyOf(entry.props),
      };
    }
  }
  return null;
}

/** Map a user-interaction event to the action the pressed entry carries. */
export function pendingActionForEvent(
  event: Pick<UserInteractionEvent, 'source'>,
  timeline: readonly { props: WidgetProps | null | undefined }[]
): GlanceableWidgetAction | null {
  return pressedEntryForEvent(event, timeline)?.action ?? null;
}

/**
 * Rebuild the widget props from the last snapshot and replace the timeline.
 *
 * The props carry the surface extras (the press's failure line), so this runs
 * only for a press that did not republish the tray. `updateSnapshot` leaves a
 * single frame behind, which would drop the delayed and expiry frames the sink
 * wrote: a widget nothing refreshes after this press would then keep claiming
 * the line as current past `expiresAt`. Hand WidgetKit the same frames the sink
 * does; `null` means a terminal blank, whose single frame stands.
 */
function republishWidgetProps(): void {
  const snapshot = getGlanceableSnapshotForSignedInScope();
  if (snapshot === null) {
    return;
  }
  const translate = (key: string): string => i18n.t(key);
  const homeData = getHomeWidgetDataForSnapshot(snapshot);
  const props = toWidgetProps(buildGlanceableViewProps(snapshot, {}, translate, homeData));
  ActiveAgentsWidget.updateSnapshot(props);
  const frames = widgetTimelineFrames(snapshot, props, translate, homeData);
  if (frames !== null) {
    ActiveAgentsWidget.updateTimeline(frames);
  }
}

/** Where an Approve with nothing to answer lands: the agents list the body tap opens. */
const OPEN_AGENTS_URI = LAUNCHER_SESSION_URL_PREFIX;

/**
 * Open a Kilo deep link from a press. A host that cannot bring the app up
 * leaves the settled widget on screen; the sweep itself must not fail on it.
 */
async function openFromPress(uri: string): Promise<void> {
  try {
    await Linking.openURL(uri);
  } catch {
    // Contained: see above.
  }
}

/**
 * Run one press. New agent opens the new-session screen: starting an agent
 * needs the composer, and the press already brought the app up.
 *
 * Approve runs in place. `runWidgetApprove` republishes the tray through every
 * sink on success, which writes fresh widget props and is the answer the widget
 * shows; a failed call pushes Approve's own couldn't-do-it feedback here,
 * because no republish happens. An approve that cannot complete in place
 * (`none`: nothing waiting; `no-permission`: the agent asked a free-form
 * question the widget must never invent an answer to; `locked`: Biometric App
 * Lock requires authenticating in the app) opens the agents list — the same
 * destination the Android twin opens (`glanceable-android/register.ts`).
 */
async function performWidgetAction(press: PressedEntry): Promise<void> {
  const { action } = press;
  if (action === PRESS_ACTIONS.newAgent) {
    await openFromPress(LAUNCHER_NEW_AGENT_URL);
    return;
  }
  // Retire the previous press's failure line before this one runs. A success
  // republishes the tray from inside `runWidgetApprove`, and the builder reads
  // this module's extras while it does: a leftover couldn't-approve line would
  // ride out with the fresh counts and show an error for an approval that just
  // worked. Clearing up front also makes every outcome below the only writer.
  // The sweep runs its presses sequentially, so no sibling press can observe
  // the gap.
  setSurfaceExtras({ ...getSurfaceExtras(), actionFeedback: null });
  const result = await runWidgetApprove(press.approvalKey);
  if (result.kind === 'approved') {
    return;
  }
  setSurfaceExtras({
    ...getSurfaceExtras(),
    // The failure line is Approve's own retry copy, so Approve stays offered
    // and the body tap still opens Kilo.
    actionFeedback: result.kind === 'failed' ? 'couldNotApprove' : null,
  });
  republishWidgetProps();
  if (
    result.kind === 'none' ||
    result.kind === 'no-permission' ||
    result.kind === 'stale' ||
    result.kind === 'locked'
  ) {
    await openFromPress(OPEN_AGENTS_URI);
  }
}

let sweeping = false;
/**
 * Set by a press that lands while a pass is in flight. The running sweep owes
 * such a press a pass of its own rather than returning, or the tap would only
 * be answered at the next launch or foreground.
 */
let resweepRequested = false;

/**
 * The presses a live listener read out of the timeline while a pass was in
 * flight. Each is held with the action it named, because the marker itself does
 * not survive to the follow-up pass: the running pass's clearing write replaces
 * the timeline it read, and the answered action's own republish (`iosSink` or
 * `republishWidgetProps`) replaces it again — both write whole timelines built
 * from a snapshot, so a marker patched in after the read is gone.
 */
let carriedPresses: PressedEntry[] = [];

/**
 * The delivery reads a mid-pass press started, still in flight. The sweep waits
 * them out before it decides whether to stop: a read that settles after the
 * pass it raced would place its press in `carriedPresses` with no pass left to
 * answer it, so the tap would only be answered at the next launch or foreground.
 */
let carriesInFlight: Promise<void>[] = [];

/**
 * Wait out every delivery read started so far, plus any that start while
 * waiting: a press that lands during the wait is still owed this sweep a pass.
 */
async function settleCarries(): Promise<void> {
  while (carriesInFlight.length > 0) {
    const inFlight = carriesInFlight;
    carriesInFlight = [];
    // eslint-disable-next-line no-await-in-loop -- a press that lands during the wait joins the next batch
    await Promise.all(inFlight);
  }
}

/** Read and clear the presses held from mid-pass. */
function takeCarriedPresses(): PressedEntry[] {
  const carried = carriedPresses;
  carriedPresses = [];
  return carried;
}

/**
 * Hold the press a live interaction event maps to, reading the timeline now
 * rather than after the running pass: the pass's own writes are what take the
 * marker away. A read failure yields nothing to hold, which leaves the pass
 * queued for this press to read the timeline again.
 */
async function carryPendingPress(
  event: Pick<UserInteractionEvent, 'source'> | undefined
): Promise<void> {
  if (event === undefined) {
    return;
  }
  try {
    const press = pressedEntryForEvent(event, await ActiveAgentsWidget.getTimeline());
    if (press !== null && !carriedPresses.some(carried => samePress(carried, press))) {
      carriedPresses.push(press);
    }
  } catch {
    // A native timeline read failure must not reject into the listener's
    // fire-and-forget call.
  }
}

/** Read and clear the queued re-sweep request, if a press asked for one. */
function takeResweepRequest(): boolean {
  const requested = resweepRequested;
  resweepRequested = false;
  return requested;
}

/**
 * One pass: run every press the timeline still carries, plus every press held
 * from a read taken while a previous pass was in flight. The run set and the
 * clearing write come from a single read, and the write is issued before any
 * action runs, so a marker the read saw is run and cleared together: a press is
 * never cleared without being answered. A held press has no marker left to
 * clear — the writes it raced already took it — so it is answered from the held
 * read, which is dropped when this read still carries its marker so the same
 * press never runs twice. The marker is cleared before the action is invoked, so
 * a crash mid-action reads as a dropped press instead of a repeated one.
 *
 * The pass reads the timeline itself instead of reusing a snapshot taken while
 * validating a live event: another press may have patched a marker in after that
 * snapshot, and the clearing write would replace the timeline and erase it. The
 * fresh read picks that marker up, so the newer press is answered rather than
 * dropped when its own event arrives after the write.
 *
 * A marker past its TTL is cleared by that same write but never run: the
 * extension stops carrying a press after `PENDING_ACTION_TTL_MS`, and a marker
 * that somehow outlived one must not be answered late.
 */
async function sweepPendingActions(): Promise<PressedEntry[]> {
  const timeline = await ActiveAgentsWidget.getTimeline();
  const pending = new Set<number>();
  const pressed: PressedEntry[] = [];
  for (const [index, entry] of timeline.entries()) {
    const rawAction = pressActionOf(entry.props);
    if (rawAction === PRESS_ACTIONS.approve || rawAction === PRESS_ACTIONS.newAgent) {
      // Every marker this read sees is cleared by the write below, a stale one
      // included: the extension stops re-attaching a marker past its TTL, but
      // one that outlived it must not sit in storage. Only a fresh marker runs
      // — an old press is dropped, never answered late.
      pending.add(index);
      const action = pendingActionOf(entry.props);
      if (action !== null) {
        pressed.push({
          date: entry.date.getTime(),
          pressedAt: pressActionAtOf(entry.props),
          action,
          approvalKey: pressApprovalKeyOf(entry.props),
        });
      }
    }
  }
  for (const carried of takeCarriedPresses()) {
    if (!pressed.some(read => samePress(read, carried))) {
      pressed.push(carried);
    }
  }
  if (pending.size > 0) {
    ActiveAgentsWidget.updateTimeline(
      timeline.map((entry, index) =>
        pending.has(index) ? { date: entry.date, props: stripPendingAction(entry.props) } : entry
      )
    );
  }
  for (const press of pressed) {
    // Sequential by design: each action can republish the surface, and two
    // overlapping republishes could push the props out of order.
    // eslint-disable-next-line no-await-in-loop -- one answer on screen at a time
    await performWidgetAction(press);
  }
  return pressed;
}

/**
 * The sweep: run every press the timeline still carries, and keep sweeping
 * while a press asked for another pass. A press the live listener delivers
 * while a pass is in flight sets `resweepRequested` and is held from the
 * timeline read taken at delivery, so the follow-up pass answers it even though
 * the running pass's own writes have since erased its marker. The sweep waits
 * for that read before it decides to stop, so a read that settles after the
 * pass it raced still gets its pass.
 *
 * The press marker rides the `expo-widgets` widget timeline the App Intent
 * patches, and that timeline exists only on iOS: `expo-widgets` has no widget
 * timeline or interaction events elsewhere, so this reads an empty timeline and
 * runs nothing where the surface does not exist. Android answers the same press
 * from the widget host's headless task (`glanceable-android/register.ts`).
 * Nothing here forks on the platform, so both platforms run the same code.
 *
 * `event` is the live path's interaction: the sweep then only runs when the
 * event's source carries one of this widget's press markers — a Live Activity
 * button or another widget kind reports its own source and owns no marker
 * here. The launch and foreground sweeps pass no event and run every marker.
 */
export async function runPendingWidgetActions(
  event?: Pick<UserInteractionEvent, 'source'>
): Promise<void> {
  if (event !== undefined && event.source !== WIDGET_NAME) {
    return;
  }
  if (sweeping) {
    resweepRequested = true;
    const carry = carryPendingPress(event);
    carriesInFlight.push(carry);
    await carry;
    return;
  }
  sweeping = true;
  try {
    if (event !== undefined) {
      // Validation only: the sweep reads the timeline again before clearing,
      // so a marker patched after this snapshot is still in the write's base.
      const timeline = await ActiveAgentsWidget.getTimeline();
      if (pendingActionForEvent(event, timeline) === null) {
        // A press may have landed while this read was in flight. Settle its
        // delivery read and run a fresh pass for it rather than dropping it.
        await settleCarries();
        if (!takeResweepRequest()) {
          return;
        }
      }
    }
    do {
      // eslint-disable-next-line no-await-in-loop -- a pass republishes the surface, so passes must not overlap
      const answered = await sweepPendingActions();
      // The running pass may have finished while a press it has to answer was
      // still reading the timeline. Wait that read out before deciding to stop,
      // so the pass below answers the held press instead of the next launch.
      // eslint-disable-next-line no-await-in-loop -- the follow-up pass owes these reads their answer
      await settleCarries();
      // A live read can snapshot the marker before the foreground pass
      // clears it but resolve afterwards. Don't replay it on the next pass.
      if (carriedPresses.length > 0) {
        carriedPresses = carriedPresses.filter(
          press => !answered.some(read => samePress(read, press))
        );
      }
    } while (takeResweepRequest());
  } catch {
    // A native timeline read/write failure must not throw into the caller;
    // the next launch or foreground sweep retries.
  } finally {
    sweeping = false;
  }
}

/**
 * The live listener and which registration owns it, mirroring
 * `registerGlanceableApproveAction`: a second registration must not add a
 * second listener — two sweeps would race the same markers — and only the
 * registration still holding this id may remove it.
 */
let subscription: ReturnType<typeof addUserInteractionListener> | null = null;
let registrationId = 0;

/**
 * Subscribe the live path and sweep once at startup. The root layout imports
 * this on both platforms, and the module stays platform-neutral: the press
 * marker rides the `expo-widgets` widget timeline, which exists only on iOS, so
 * a call elsewhere subscribes to an inert listener and sweeps an empty
 * timeline. The capability check therefore lives once, at the registration
 * boundary (`glanceable-ios/register.ts`, the same place the sibling
 * `registerGlanceableApproveAction` gets its iOS scope); Android runs the same
 * Approve from the widget host's headless task (`glanceable-android/register.ts`).
 *
 * The one user-visible difference is when Approve runs: Android's task answers
 * the press in the background the moment it is tapped, while an iOS Approve is
 * answered at this process's next launch or foreground, because an App Intent
 * cannot run this JS in a cold process. Both run the same shared approve
 * (`lib/glanceable/widget-actions`). New agent opens the app on both platforms.
 *
 * A second call replaces neither the listener nor the ownership: the returned
 * unsubscribe removes the listener only while its own registration still owns
 * it.
 */
export function registerWidgetActionHandling(): () => void {
  const id = (registrationId += 1);
  subscription ??= addUserInteractionListener(event => {
    void runPendingWidgetActions(event);
  });
  // A press that patched the marker before JS subscribed (the app was dead, or
  // still launching) is picked up by this launch sweep instead of being lost.
  void runPendingWidgetActions();
  return () => {
    // A later registration owns the listener now, so clearing it here would
    // disable the press handling that registration installed.
    if (id !== registrationId) {
      return;
    }
    registrationId += 1;
    subscription?.remove();
    subscription = null;
  };
}
