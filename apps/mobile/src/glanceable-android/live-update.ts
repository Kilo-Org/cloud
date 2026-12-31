import {
  type GlanceableAgentsSnapshot,
  glanceableAgentsSnapshotSchema,
  isEligibleGlanceableWork,
  isTerminalGlanceableStatus,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { type AndroidNotificationChannelId } from '@kilocode/notifications/schemas';
import { requireOptionalNativeModule } from 'expo';

import { getHomeWidgetDataForSnapshot } from '@/lib/glanceable/home-widget-data';
import { type WaitingAsk } from '@/lib/glanceable/waiting-ask';
import { LAUNCHER_SESSION_URL_PREFIX, launcherSessionUrl } from '@/lib/launcher-surfaces';
import { parseTimestamp } from '@/lib/utils';

import { widgetRedrawBoundaries } from './widget-boundaries';

/**
 * JS wrapper over the local `ActiveAgentsLiveUpdate` native module. The native
 * side owns the notification id and the promotion gate; the JS side owns the
 * translated copy, the notification kind's channel, the alert decision, and the
 * revision guard (see android-sink). Channel creation stays on the JS side too:
 * `ensureAndroidNotificationChannels` in `@/lib/notifications` owns the names,
 * importance, and Do Not Disturb override.
 */

/**
 * One card: the system-template content plus its actions. A single record keeps
 * both native entry points within Expo's eight-argument `Function` limit.
 * `approveLabel` and `newAgentLabel` are null when the card omits that action.
 */
export type LiveUpdateCard = {
  title: string;
  text: string;
  textIsError: boolean;
  subText: string | null;
  compactText: string | null;
  openLabel: string;
  openUrl: string;
  approveLabel: string | null;
  approveSessionId: string | null;
  approvePermissionId: string | null;
  newAgentLabel: string | null;
  newAgentUrl: string;
};

type LiveUpdateNativeModule = {
  isPromotionCapable(): boolean;
  isDndAccessGranted(): boolean;
  isDeviceLocked(): boolean;
  start(
    card: LiveUpdateCard,
    channelId: AndroidNotificationChannelId,
    alerting: boolean,
    promotion: boolean
  ): void;
  startWithNeedsInput?(
    card: LiveUpdateCard,
    channelId: AndroidNotificationChannelId,
    alerting: boolean,
    promotion: boolean,
    needsInput: boolean
  ): void;
  update(
    card: LiveUpdateCard,
    channelId: AndroidNotificationChannelId,
    alerting: boolean,
    timeoutMs: number
  ): void;
  updateWithNeedsInput?(
    card: LiveUpdateCard,
    channelId: AndroidNotificationChannelId,
    alerting: boolean,
    timeoutMs: number,
    needsInput: boolean
  ): void;
  end(): void;
  setWidgetSnapshot(snapshot: string, expiresAt: number): void;
  setWidgetSnapshotWithRedraw?(snapshot: string, expiresAt: number, redrawTimes: string): void;
  getWidgetSnapshot(): string | null;
  getPostedChannel(): string | null;
};

const nativeModule = requireOptionalNativeModule<LiveUpdateNativeModule>('ActiveAgentsLiveUpdate');

/**
 * API 36.1+ promotion capability: SDK_INT_FULL >= 36_001_000 and
 * NotificationManager.canPostPromotedNotifications(). Mirrors the native gate.
 */
function isPromotionCapable(): boolean {
  return nativeModule?.isPromotionCapable() ?? false;
}

/**
 * Whether the user still grants this app Do Not Disturb access — the system
 * settings row that lets the needs-input card break through Do Not Disturb.
 * Null when the native module is absent (iOS, or a build older than the query),
 * where the app keeps asking for the override and lets the framework decide.
 */
export function getDndAccessGranted(): boolean | null {
  return nativeModule?.isDndAccessGranted() ?? null;
}

/**
 * Whether the device is locked behind a credential. False when the native
 * module is absent (iOS, where the OS authentication flag guards the action),
 * and fails closed to true if the native query throws.
 */
export function isDeviceLocked(): boolean {
  try {
    return nativeModule?.isDeviceLocked() ?? false;
  } catch {
    return true;
  }
}

// i18n-dup-ok: 'glanceable.openSession' repeats the English word of the open-state keys of a pull
// request, a finding and an invoice — a status adjective cs, pl, be and ru decline apart from the
// imperative — and of two feature CTAs the catalogs render as a noun (fr "Ouverture", de "Offen",
// es "Apertura"), so this notification and Live Activity button keeps its own key.
const OPEN_SESSION_LABEL_KEY = 'glanceable.openSession';
const APPROVE_LABEL_KEY = 'common.approve';

/** No recorded ask: Open falls back to the Agents tab, never a guessed session. */
const OPEN_AGENTS_URL = LAUNCHER_SESSION_URL_PREFIX;

/** The two notification actions, both named by the one recorded waiting ask. */
type NotificationActions = {
  openLabel: string;
  openUrl: string;
  approveLabel: string | null;
  approveSessionId: string | null;
  approvePermissionId: string | null;
};

/**
 * Only a cloud-agent permission ask that names its pending request offers
 * Approve; the action answers that request by id, so a surface with no request
 * named keeps Open alone. The session and permission ids stay out of visible
 * copy: never the title, the text, the compact text, or the label.
 */
export function buildNotificationActions(
  ask: WaitingAsk | null,
  translate: (key: string) => string
): NotificationActions {
  const canApprove =
    ask?.status === 'permission' && ask.isCloudAgent && ask.boundPermissionId !== null;
  return {
    openLabel: translate(OPEN_SESSION_LABEL_KEY),
    openUrl: ask === null ? OPEN_AGENTS_URL : launcherSessionUrl(ask.kiloSessionId),
    approveLabel: canApprove ? translate(APPROVE_LABEL_KEY) : null,
    approveSessionId: canApprove ? ask.kiloSessionId : null,
    approvePermissionId: canApprove ? ask.boundPermissionId : null,
  };
}

/**
 * Post the card. `openUrl` is the recorded waiting session's deep link, or the
 * Agents tab when nothing waits; a non-null `approveLabel` adds the Approve
 * action the receiver answers headlessly, and `newAgentLabel` the New agent one.
 */
// eslint-disable-next-line max-params -- the card, its kind's channel and alert, and its kind's needs-input decision
export function start(
  card: LiveUpdateCard,
  channelId: AndroidNotificationChannelId,
  alerting: boolean,
  needsInput?: boolean
): void {
  // The original four-argument native entry point stays for older builds;
  // newer builds expose the explicit-flag variant. An omitted flag keeps the
  // legacy channel-id inference.
  if (needsInput !== undefined && nativeModule?.startWithNeedsInput !== undefined) {
    nativeModule.startWithNeedsInput(card, channelId, alerting, isPromotionCapable(), needsInput);
    return;
  }
  nativeModule?.start(card, channelId, alerting, isPromotionCapable());
}

// eslint-disable-next-line max-params -- the card, its kind's channel and alert, its native terminal timeout, and its kind's needs-input decision
export function update(
  card: LiveUpdateCard,
  channelId: AndroidNotificationChannelId,
  alerting: boolean,
  timeoutMs = 0,
  needsInput?: boolean
): void {
  // The native `update` carries the terminal timeout instead of the promotion
  // flag; it reads the promotion gate from its own `isPromotionCapable()`.
  if (needsInput !== undefined && nativeModule?.updateWithNeedsInput !== undefined) {
    nativeModule.updateWithNeedsInput(card, channelId, alerting, timeoutMs, needsInput);
    return;
  }
  nativeModule?.update(card, channelId, alerting, timeoutMs);
}

export function end(): void {
  nativeModule?.end();
}

let widgetSnapshotWriteEpoch = 0;
let lastWrittenWidgetSnapshot: GlanceableAgentsSnapshot | null = null;

/**
 * Local instants where the placed widget's copy changes without new data. The
 * native expiry already redraws at `expiresAt`, so that instant is left to the
 * expiry alarm; later boundaries still matter because the Home widget retains
 * its counts and dynamic wake/footer copy past activity expiry.
 */
function widgetRedrawTimes(
  snapshot: GlanceableAgentsSnapshot,
  expiresAt: number,
  now: number
): number[] {
  if (isTerminalGlanceableStatus(snapshot.status)) {
    return [];
  }
  const homeData = getHomeWidgetDataForSnapshot(snapshot);
  const presented = homeData.snapshot;
  const showsClock =
    presented.status === 'empty' ||
    ((presented.status === 'happy' || presented.status === 'stale') &&
      isEligibleGlanceableWork(presented));
  if (!showsClock) {
    return [];
  }
  return widgetRedrawBoundaries(snapshot, homeData, now).filter(
    at => expiresAt <= 0 || at !== expiresAt
  );
}

/** Persist before rendering; the native receiver owns the expiry and local redraw boundaries. */
export function setWidgetSnapshot(snapshot: GlanceableAgentsSnapshot): void {
  widgetSnapshotWriteEpoch += 1;
  lastWrittenWidgetSnapshot = snapshot;
  const now = Date.now();
  const expiresAt = parseTimestamp(snapshot.expiresAt).getTime();
  const needsExpiry =
    (snapshot.status === 'happy' || snapshot.status === 'stale') &&
    isEligibleGlanceableWork(snapshot) &&
    Number.isFinite(expiresAt) &&
    expiresAt > now;
  const serialized = JSON.stringify(snapshot);
  const deadline = needsExpiry ? expiresAt : 0;
  if (nativeModule?.setWidgetSnapshotWithRedraw !== undefined) {
    const redrawTimes = widgetRedrawTimes(snapshot, deadline, now);
    nativeModule.setWidgetSnapshotWithRedraw(serialized, deadline, JSON.stringify(redrawTimes));
  } else {
    nativeModule?.setWidgetSnapshot(serialized, deadline);
  }
}

/** Monotonic write counter: every snapshot write invalidates cached widget props. */
export function getWidgetSnapshotWriteEpoch(): number {
  return widgetSnapshotWriteEpoch;
}

/** The snapshot most recently handed to native storage, by reference. */
export function getLastWrittenWidgetSnapshot(): GlanceableAgentsSnapshot | null {
  return lastWrittenWidgetSnapshot;
}

/** Native storage is authoritative even when an obsolete headless task was already queued. */
export function getStoredWidgetSnapshot(): GlanceableAgentsSnapshot | null {
  const raw = nativeModule?.getWidgetSnapshot();
  if (raw == null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = glanceableAgentsSnapshotSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * The channel the native module last posted the fixed ongoing notification on,
 * or null when no card is posted. The module writes the marker only after a
 * successful post and clears it on dismiss, so it — not the widget snapshot,
 * which is stored whether or not a card was posted — proves the card exists.
 */
export function getPostedNotificationChannel(): string | null {
  return nativeModule?.getPostedChannel() ?? null;
}
