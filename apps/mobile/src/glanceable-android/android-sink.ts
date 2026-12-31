import {
  GLANCEABLE_TERMINAL_MS,
  type GlanceableAgentsSnapshot,
  isStartableGlanceableWork,
  isTerminalGlanceableStatus,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  type AgentNotificationKind,
  agentNotificationKindForAndroidChannelId,
  agentNotificationKindForGlanceableSnapshot,
  androidChannelIdForAgentKind,
} from '@kilocode/notifications/schemas';
import {
  getActionNotice,
  pruneActionNotice,
  setGlanceableActionApproving,
  setGlanceableActionNotice,
} from '@/lib/glanceable/action-notice';
import { getLiveActivityEnabled } from '@/lib/glanceable/live-activity-switch';
import {
  getGlanceableDelivery,
  type GlanceableSink,
  type GlanceableSinkContext,
} from '@/lib/glanceable/sink-registry';
import { parseTimestamp } from '@/lib/utils';
import { ensureAndroidNotificationChannels } from './ensure-notification-channels';
import {
  end as endLiveUpdate,
  getPostedNotificationChannel,
  getStoredWidgetSnapshot,
  setWidgetSnapshot,
  start as startLiveUpdate,
  update as updateLiveUpdate,
} from './live-update';
import { cardAction, cardFor } from './notification-card';
import { isNotificationPermissionGranted } from './permission';
import {
  invalidateWidgetPropsCache,
  lastWidgetSnapshot,
  renderWidgetNow,
  translate,
  widgetPropsFor,
} from './widget-render';

// Import side effect: installs the real token delivery. The root layout's
// `@/glanceable-ios/register` used to pull it in through `adopt-activity.ts`,
// but that module is empty-stubbed on Android and headless Android processes
// (push, periodic refresh, widget and approve tasks) load this sink without a
// route tree. Without this import the Android ongoing token never registers
// and scope cleanup stays on the no-op delivery.
import '@/lib/glanceable/delivery-registration';

// Re-exported because the approve task and the widget suite import them from the
// sink; the notice state itself lives in `@/lib/glanceable/action-notice`.
export { setGlanceableActionApproving, setGlanceableActionNotice };

/**
 * Android owns the widget expiry and notification timeout. The sink supplies
 * translated copy, persists the latest snapshot, and fences pending starts.
 * Ending the ongoing notification never cancels a still-eligible widget expiry.
 */
let notificationActive = false;
let revision = 0;
/**
 * The kind the posted card carries, so entering needs-input is detectable: only
 * the first entry alerts, and repeated updates of an unchanged kind stay quiet.
 * A JS restart empties this memory while the native card stays in the shade, so
 * the first publication of a fresh process adopts the kind the durable native
 * mirror recorded (see `publish`).
 */
let notificationKind: AgentNotificationKind | null = null;
// One adoption per JS process: the native mirror is overwritten by the first
// publication, so later publications cannot read the previous process's kind.
let storedKindAdopted = false;
let pending: {
  snapshot: GlanceableAgentsSnapshot;
  ctx: GlanceableSinkContext;
} | null = null;
let startEpoch = 0;
let terminalExpiresAt: number | null = null;
/**
 * The most recent `startOrUpdate` submission. The background push path awaits
 * it (`waitForNativeStart`) so a headless task cannot finish — and its process
 * be torn down — before the native post lands, and a native failure rejects the
 * task for an OS retry.
 */
let inflightStart: Promise<void> | null = null;
/**
 * The approve state the posted card draws ("Approving…", a failure line, or
 * neither), so a change in it — from either Approve — redraws the card.
 */
const NO_ACTION = JSON.stringify({ approving: false, failure: null });
let postedAction = NO_ACTION;

function actionKey(snapshot: GlanceableAgentsSnapshot): string {
  return JSON.stringify(cardAction(snapshot));
}

/**
 * A needs-input card is the kind that asks the user a question, so its first
 * entry alerts; a progress card is a silent status update, and a later update
 * inside the same kind must not re-alert.
 */
function shouldAlert(kind: AgentNotificationKind): boolean {
  return kind === 'needs-input' && notificationKind !== 'needs-input';
}

/** Keep action fields and kind bookkeeping identical on every native post path. */
function postNotification(
  snapshot: GlanceableAgentsSnapshot,
  method: 'start' | 'update',
  terminalText?: string
): void {
  const kind = agentNotificationKindForGlanceableSnapshot(snapshot);
  const card = cardFor(snapshot, terminalText);
  const channelId = androidChannelIdForAgentKind(kind);
  const needsInput = kind === 'needs-input';
  if (method === 'start') {
    startLiveUpdate(card, channelId, shouldAlert(kind), needsInput);
  } else {
    const timeoutMs =
      terminalText === undefined || terminalExpiresAt === null
        ? 0
        : Math.max(1, terminalExpiresAt - Date.now());
    updateLiveUpdate(card, channelId, shouldAlert(kind), timeoutMs, needsInput);
  }
  notificationKind = kind;
  revision = snapshot.revision;
  postedAction = terminalText === undefined ? actionKey(snapshot) : NO_ACTION;
}

function hasCurrentWork(snapshot: GlanceableAgentsSnapshot): boolean {
  return (
    (snapshot.status === 'happy' || snapshot.status === 'stale') &&
    isStartableGlanceableWork(snapshot) &&
    parseTimestamp(snapshot.expiresAt).getTime() > Date.now()
  );
}

function endNotification(): void {
  endLiveUpdate();
  notificationActive = false;
  notificationKind = null;
  revision = 0;
  pending = null;
  startEpoch += 1;
  terminalExpiresAt = null;
  postedAction = NO_ACTION;
}

/**
 * Start the ongoing notification once permission is granted. Permission-denied
 * emits record the latest eligible snapshot so a later gesture can restart it.
 *
 * `carryNotice` marks the stored-notice render (`renderStoredSnapshotWithNotice`),
 * which must reach a card still in the shade even after the snapshot's
 * `expiresAt`: an eligible card is posted ongoing with no native deadline, so its
 * Approve can be tapped past the expiry, and the failure line that tap draws must
 * not be gated on `hasCurrentWork`.
 */
async function tryStartOrUpdate(
  snapshot: GlanceableAgentsSnapshot,
  ctx: GlanceableSinkContext,
  options: { carryNotice?: boolean } = {}
): Promise<void> {
  const carryNotice = options.carryNotice === true;
  // The in-app switch is checked first: it is the one the user set here, and
  // honoring it costs no native call. The notification permission still decides
  // the rest. The widget is deliberately not gated — placing one is the opt-in.
  if (!getLiveActivityEnabled() || (!carryNotice && !hasCurrentWork(snapshot))) {
    pending = null;
    return;
  }
  // A pending notice must reach the surface even when the counts did not
  // change: it is the only carrier of the retryable failure, and the republish
  // that carries it can arrive with the same counts (or not arrive at all).
  if (
    notificationActive &&
    snapshot.revision <= revision &&
    getActionNotice() === null &&
    postedAction === actionKey(snapshot)
  ) {
    return;
  }
  if (notificationActive) {
    postNotification(snapshot, 'update');
    terminalExpiresAt = null;
    return;
  }

  const epoch = startEpoch;
  const granted = await isNotificationPermissionGranted();
  if (epoch !== startEpoch || (!carryNotice && !hasCurrentWork(snapshot))) {
    return;
  }
  if (granted) {
    // Android 8+ drops a post whose channel does not exist yet, and the JS side
    // owns channel creation, so the channel is ensured before the first start.
    const channelsReady = await ensureAndroidNotificationChannels();
    if (epoch !== startEpoch || (!carryNotice && !hasCurrentWork(snapshot))) {
      return;
    }
    if (!channelsReady) {
      // The channel the post needs does not exist, so the framework would drop it.
      // The start stays owned by this epoch: a teardown that ran while the pass was
      // outstanding already cleared `pending` and advanced the epoch, and the fence
      // above would have returned.
      pending = { snapshot, ctx };
      return;
    }
    // eslint-disable-next-line typescript-eslint/no-unnecessary-condition -- a concurrent start/retry can set notificationActive while awaiting permission
    if (notificationActive) {
      if (snapshot.revision > revision) {
        postNotification(snapshot, 'update');
        terminalExpiresAt = null;
      }
      return;
    }
    postNotification(snapshot, 'start');
    notificationActive = true;
    terminalExpiresAt = null;
    pending = null;
    getGlanceableDelivery().registerTokens(snapshot, ctx.organizationId, ctx.userId);
    return;
  }
  pending = { snapshot, ctx };
}

/**
 * Re-render the surface the app last published, read back from Android's own
 * storage, so a headless tap that cannot reach the backend still shows its
 * pending notice. Reusing `tryStartOrUpdate` keeps the one render path: the
 * in-app switch, the permission gate, the revision bookkeeping, and the
 * notification actions; its start branch re-posts the fixed native id, so the
 * counts stay and only the text gains the notice.
 *
 * The card is posted ongoing with no native deadline, so it can still be in the
 * shade with its Approve action after the stored snapshot's `expiresAt`; the
 * `carryNotice` render therefore ignores that deadline and draws the notice on
 * the card the user tapped.
 *
 * Returns when the render is on the notification: the headless task finishes
 * with this promise, so a fire-and-forget update would be lost with the process
 * and the failure line the user's tap produced would never be shown.
 */
export async function renderStoredSnapshotWithNotice(ctx: GlanceableSinkContext): Promise<void> {
  const snapshot = getStoredWidgetSnapshot();
  if (snapshot === null) {
    return;
  }
  await tryStartOrUpdate(snapshot, ctx, { carryNotice: true });
}

/**
 * Redraw a posted card whose approve state changed outside a publish. The Home
 * widget's in-place Approve settles by changing the shared surface extras, which
 * no snapshot carries, so without this the card would keep "Approving…" and hide
 * Approve until an unrelated snapshot arrived. Never starts a card.
 */
export function refreshPostedCardAction(): void {
  const snapshot = lastWidgetSnapshot();
  const changed = snapshot !== null && postedAction !== actionKey(snapshot);
  if (notificationActive && changed && hasCurrentWork(snapshot)) {
    postNotification(snapshot, 'update');
  }
}

/** Retry a pending start after permission turns granted. Caller owns the check. */
async function retryPendingStart(): Promise<void> {
  const p = pending;
  if (p === null || notificationActive || !getLiveActivityEnabled()) {
    return;
  }
  // Native storage is authoritative: a newer publication (or another process's
  // task) may have replaced the snapshot since this start was deferred. Fall
  // back to the deferred snapshot only when storage is empty.
  const currentSnapshot = getStoredWidgetSnapshot() ?? p.snapshot;
  if (!hasCurrentWork(currentSnapshot)) {
    return;
  }
  // Same fence as the first start: the channel must exist before the post.
  const epoch = startEpoch;
  const channelsReady = await ensureAndroidNotificationChannels();
  // Re-resolve after awaiting channel setup so one snapshot serves both the
  // eligibility fence and the post.
  const snapshot = getStoredWidgetSnapshot() ?? p.snapshot;
  if (
    epoch !== startEpoch ||
    pending !== p ||
    !getLiveActivityEnabled() ||
    !hasCurrentWork(snapshot)
  ) {
    return;
  }
  if (!channelsReady) {
    // `pending` already owns `p`; reassigning it would resurrect a start a
    // teardown cleared. The next foreground retries the pass.
    return;
  }
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition -- a concurrent start/update can post while awaiting the channel
  if (notificationActive) {
    return;
  }
  postNotification(snapshot, 'start');
  notificationActive = true;
  terminalExpiresAt = null;
  pending = null;
  getGlanceableDelivery().registerTokens(snapshot, p.ctx.organizationId, p.ctx.userId);
}

/**
 * App foreground: start the pending ongoing once permission is granted, for
 * example after the user turned notifications on in Settings. A missing
 * permission stays silent: the user never asked for this surface, and the
 * Notifications screen owns the request.
 */
export async function handleAppStateActive(): Promise<void> {
  if (pending !== null && (await isNotificationPermissionGranted())) {
    await retryPendingStart();
  }
}

export const androidSink: GlanceableSink = {
  publish(snapshot) {
    // A zero needs-input snapshot ends the ask the notice belongs to.
    pruneActionNotice(snapshot);
    // The native card survives a JS restart. Read the durable posted-channel
    // marker before it is overwritten and adopt the kind it recorded, so a
    // needs-input card that is already in the shade does not alert again on the
    // fresh process. The marker (not the widget snapshot, which is stored
    // whether or not a card was posted) is what proves the card still exists:
    // permission denial, a failed start, or a dismissed card leaves no marker,
    // so the first real needs-input post still alerts.
    if (!storedKindAdopted) {
      storedKindAdopted = true;
      if (!notificationActive) {
        const storedKind = agentNotificationKindForAndroidChannelId(getPostedNotificationChannel());
        if (storedKind !== null) {
          notificationKind = storedKind;
        }
      }
    }
    setWidgetSnapshot(snapshot);
    const props = widgetPropsFor(snapshot);
    renderWidgetNow(props);
    const eligible = hasCurrentWork(snapshot);
    if (eligible) {
      terminalExpiresAt = null;
    } else {
      pending = null;
      startEpoch += 1;
      if (isTerminalGlanceableStatus(snapshot.status) || !notificationActive) {
        // Also dismiss the fixed native id after a JS restart, without starting an empty ongoing.
        endNotification();
        return;
      }
      terminalExpiresAt ??= Date.now() + GLANCEABLE_TERMINAL_MS;
      if (terminalExpiresAt <= Date.now()) {
        endNotification();
        return;
      }
    }
    if (
      notificationActive &&
      (snapshot.revision > revision || postedAction !== actionKey(snapshot))
    ) {
      postNotification(
        snapshot,
        'update',
        eligible ? undefined : (props.statusLine ?? translate('glanceable.empty'))
      );
    }
  },

  startOrUpdate(snapshot, ctx) {
    inflightStart = tryStartOrUpdate(snapshot, ctx);
  },

  async waitForNativeStart() {
    await inflightStart;
  },

  endImmediate() {
    // The scope subscription also delivers widget updates while no work is active.
    endNotification();
  },
};

/** Test-only: drop JS state without touching Android-owned storage or deadlines. */
export function _resetAndroidSinkForTests(): void {
  notificationActive = false;
  notificationKind = null;
  storedKindAdopted = false;
  revision = 0;
  pending = null;
  startEpoch += 1;
  terminalExpiresAt = null;
  inflightStart = null;
  postedAction = NO_ACTION;
  invalidateWidgetPropsCache();
  setGlanceableActionNotice(null);
  setGlanceableActionApproving(false);
}
