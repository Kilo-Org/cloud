/* eslint-disable max-lines -- the plan, apply, and reconcile halves of app-owned needs-input notifications share the posted-row and identifier contracts */
/**
 * App-owned needs-input notifications.
 *
 * The live socket carries a raise (`status: 'question' | 'permission'`) faster
 * than any push, and the server suppresses its own push while the user is
 * looking at that session (presence). So while the app is foregrounded and the
 * raise is not already on screen, the app posts the notification itself: a
 * real, app-owned, actionable notification exists even where no push can be
 * delivered.
 *
 * Both carriers must land on one OS notification, so the app posts under the
 * shared contract: the same `kilo-needs-input:*` category id, the same
 * `needs-input` Android channel, the same `cloud_agent_session` `data`
 * payload the push carries, and the same iOS interruption level. The copy
 * follows the user's message-preview choice exactly as the push's copy does:
 * `full` shows the session title, and `generic` uses the shared generic copy
 * from `genericPushContentForPushData`. That is also why the plan is keyed on a
 * stable per-session identifier — a later plan for the same session replaces
 * the notification instead of stacking a second one.
 *
 * Everything here uses `expo-notifications` APIs that behave identically on
 * both platforms: the Android channel comes from the shared channel contract
 * and the iOS interruption level from the same content field, so there is no
 * `Platform.OS` branch and no `.ios.`/`.android.` split.
 *
 * `planNeedsInputNotifications` is pure. A re-plan (on a rows change or a route
 * change) can tell a row that just raised from one already raised: an unchanged
 * raise is not published again, and a raise whose shape changed is re-published
 * in place under the same per-session identifier, not stacked as a second
 * notification.
 */

import * as Notifications from 'expo-notifications';
import { type AppState } from 'react-native';

import {
  androidChannelIdForPushData,
  type NeedsInputAttentionKind,
  needsInputAttentionKindForStatus,
  needsInputCategoryId,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREVIEW_MODES,
  type NotificationPreviews,
  type PushData,
} from '@kilocode/notifications';

import { type CachedActiveSession } from '@/lib/active-sessions-live';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { postedRaiseChanged } from '@/lib/notification-raise';
import { sessionDisplayTitle } from '@/lib/session-display-title';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { getLanguageSnapshot, i18n } from '@/i18n';

import {
  discardPostedNeedsInputPublish,
  dropPostedNeedsInputNotification,
  getNeedsInputPresentationEpoch,
  getPostedNeedsInputEntry,
  markNeedsInputPosted,
  type NeedsInputNotificationRow,
  needsInputSessionOfIdentifier,
  notificationIdentifierForSession,
  type PostedNeedsInputEntry,
  postedNeedsInputEntryFollowsOsAbsent,
  postedNeedsInputEntrySequence,
  restorePostedNeedsInputEntry,
  retireNeedsInputReplyResult,
  stageNeedsInputPublish,
} from './needs-input-presentation';

export type { NeedsInputNotificationRow } from './needs-input-presentation';

export type NeedsInputNotificationPlan = {
  publish: NeedsInputNotificationRow[];
  /** Identifiers to dismiss, derived from the session id. */
  dismiss: string[];
  /**
   * Session ids in `publish` whose post replaces a raise already on screen. They
   * exist to move the notification's actions to the raise's current shape, so
   * their post must update the notification quietly: Android replays the
   * attention channel's sound on every `notify` of an existing notification, so
   * a kind flip would otherwise alert the user again for a raise they were
   * already told about. A session the same plan dismisses is never listed here —
   * its dismissal runs first, so its post is a new notification that must alert.
   */
  updates: string[];
};

/**
 * What the native layer actually did with a plan. A rejected post or dismissal
 * is reported and swallowed, so the caller uses this to keep its notified set
 * honest instead of remembering an operation that never landed.
 */
export type NeedsInputNotificationApplyResult = {
  /** The rows whose post reached the OS. */
  published: NeedsInputNotificationRow[];
  /** The identifiers whose dismissal reached the OS. */
  dismissed: string[];
};

export type NeedsInputPlanInput = {
  /**
   * The rows whose notification is currently posted — the notified set the
   * caller carries forward as `previous - dismiss + publish`; empty on the
   * first plan. A row that left needs-input or disappeared is no longer in
   * `next`, so its identifier is dismissed; a row still present under another
   * organization is dismissed and never re-posted under the old context. A
   * still-waiting row stays in the set even when the gate withholds its post.
   */
  previous: readonly NeedsInputNotificationRow[];
  /** The cached active-session rows after the change. */
  next: readonly CachedActiveSession[];
  /** Route from `usePathname()`; null when the router is not mounted. */
  pathname: string | null;
  /** `AppState.currentState` at plan time. */
  appState: typeof AppState.currentState;
  /**
   * The user's `agentAttention` preference, from the same server-resolved row
   * the Notifications screen edits. The server withholds the attention push
   * when the category is off, so the app-owned carrier must withhold its post
   * too, and dismiss a notification the toggle turned off. `undefined` while the
   * row has not loaded: the plan then neither publishes nor dismisses, because
   * falling back to ON would alert a category the user turned off.
   */
  attentionEnabled: boolean | undefined;
  /**
   * The user's message-preview choice, from the same server-resolved row: the
   * server push shows the session title only for `full`, and both carriers land
   * on one OS notification, so the app-owned post follows the same rule.
   * `undefined` while the row has not loaded, and for a legacy snapshot that
   * predates the column: the plan then posts the server's own default,
   * `generic`.
   */
  previews?: NotificationPreviews;
};

/** The raise kind, or null when the row is not waiting for input. */
function attentionKindFor(status: string | null | undefined): NeedsInputAttentionKind | null {
  return needsInputAttentionKindForStatus(status);
}

/** Path segments, so group segments like `(app)` and a query string are ignored. */
function pathSegments(pathname: string): string[] {
  const [path = ''] = pathname.split('?');
  return path
    .split('/')
    .filter(Boolean)
    .filter(segment => !(segment.startsWith('(') && segment.endsWith(')')));
}

/**
 * True when the app, not the server push, must present this session's raise: the
 * app is foregrounded, and the user is not already on that session's chat. The
 * server suppresses its push by presence while the session is being viewed, so
 * the open chat is the one case where neither carrier may duplicate the in-app
 * question card.
 */
export function shouldPublishForSession({
  appState,
  pathname,
  sessionId,
}: {
  appState: typeof AppState.currentState;
  pathname: string | null;
  sessionId: string;
}): boolean {
  if (appState !== 'active') {
    return false;
  }
  if (pathname === null) {
    return true;
  }
  const segments = pathSegments(pathname);
  return !(segments.length === 2 && segments[0] === 'agent-chat' && segments[1] === sessionId);
}

function normalizedRaiseId(raiseId: string | null | undefined): string | null {
  if (raiseId === null || raiseId === undefined || raiseId.trim() === '') {
    return null;
  }
  return raiseId;
}

function toNotificationRow(
  row: CachedActiveSession,
  kind: NeedsInputAttentionKind,
  previews: NotificationPreviews
): NeedsInputNotificationRow {
  return {
    sessionId: row.id,
    // The backend's `New session - <ISO>` is machine output, so the notification
    // shows the same 'Untitled session' fallback the session list rows use
    // instead of the raw identifier (SPOT-DEFECT e7.png).
    title: sessionDisplayTitle(row.title) ?? i18n.t('agents.sessionRow.untitled'),
    kind,
    raiseId: normalizedRaiseId(row.statusUpdatedAt),
    prUrl: row.associatedPr?.url ?? null,
    organizationId: row.organizationId ?? null,
    previews,
  };
}

/**
 * Diff the rows a notification currently stands for (`previous`) against the
 * cached rows after a change (`next`): publish the raises that are not yet
 * notified — or whose action-relevant shape (kind, associated PR) changed while
 * still waiting — dismiss the identifiers whose raise cleared, disappeared, or
 * moved to another organization. A sign-out, or the user's `agentAttention`
 * preference off, dismisses everything and publishes nothing; while that
 * preference has not loaded neither happens, so a restart can never alert a
 * category the user turned off.
 *
 * A raise that is still waiting is never dismissed merely because the app is
 * backgrounded or its chat is open — the gate only withholds the post, so the
 * notification already on screen survives a foreground/route change.
 */
export function planNeedsInputNotifications({
  previous,
  next,
  pathname,
  appState,
  attentionEnabled,
  previews,
}: NeedsInputPlanInput): NeedsInputNotificationPlan {
  const attention = new Map<string, { row: CachedActiveSession; kind: NeedsInputAttentionKind }>();
  for (const row of next) {
    const kind = attentionKindFor(row.status);
    if (kind !== null) {
      attention.set(row.id, { row, kind });
    }
  }

  const signedOut = isSignOutActive();
  // The preference row has not loaded. Posting on the default-ON fallback would
  // alert a category the user turned off, and dismissing on a default-OFF
  // fallback would drop a raise the user still wants, so the plan waits for the
  // row and leaves both the posted set and the notified set untouched.
  if (attentionEnabled === undefined && !signedOut) {
    return { publish: [], dismiss: [], updates: [] };
  }

  const presentsAttention = !signedOut && attentionEnabled === true;
  const dismiss: string[] = [];
  const alreadyNotified = new Set<string>();
  for (const row of previous) {
    alreadyNotified.add(row.sessionId);
    const current = attention.get(row.sessionId);
    if (
      !presentsAttention ||
      current === undefined ||
      (current.row.organizationId ?? null) !== row.organizationId
    ) {
      dismiss.push(notificationIdentifierForSession(row.sessionId));
    }
  }

  const publish: NeedsInputNotificationRow[] = [];
  if (presentsAttention) {
    // An unloaded preference row (or a legacy snapshot without the column)
    // posts the server's own default, `generic`: the fallback then matches what
    // the server push would show, and unlike the attention gate it never
    // withholds a post the user still wants.
    const copyPreviews: NotificationPreviews =
      previews ?? NOTIFICATION_PREFERENCE_DEFAULTS.notificationPreviews;
    for (const [sessionId, { row, kind }] of attention) {
      const notifiedRow = alreadyNotified.has(sessionId)
        ? previous.find(previousRow => previousRow.sessionId === sessionId)
        : undefined;
      if (shouldPublishForSession({ appState, pathname, sessionId })) {
        const candidate = toNotificationRow(row, kind, copyPreviews);
        if (needsRepublish(notifiedRow, candidate)) {
          publish.push(candidate);
        }
      }
    }
  }
  const dismissed = new Set(dismiss);
  const updates = publish
    .filter(
      row =>
        alreadyNotified.has(row.sessionId) &&
        !dismissed.has(notificationIdentifierForSession(row.sessionId))
    )
    .map(row => row.sessionId);

  return { publish, dismiss, updates };
}

/**
 * Whether a still-waiting raise's standing notification must be re-published in
 * place: never notified, or the copy and controls it carries moved — the kind,
 * the associated PR link the notification's Open PR action carries, the preview
 * choice, or, under `full` previews, the title the notification displays. The
 * title is compared only where it is shown: a raise that first posted while the
 * backend default title was still in place keeps that fallback until something
 * else re-publishes it, unless the title counts here. Without these checks, a
 * raise posted before the PR link reached the cache would never offer Open PR,
 * and a kind flip would keep offering the wrong controls.
 */
function needsRepublish(
  notifiedRow: NeedsInputNotificationRow | undefined,
  next: NeedsInputNotificationRow
): boolean {
  return (
    notifiedRow === undefined ||
    postedRaiseChanged(notifiedRow, next) ||
    notifiedRow.prUrl !== next.prUrl ||
    notifiedRow.previews !== next.previews ||
    (next.previews === NOTIFICATION_PREVIEW_MODES[1] && notifiedRow.title !== next.title)
  );
}

/** The push `data` a posted raise carries, matching the server's attention push. */
function pushDataForRow(
  row: NeedsInputNotificationRow
): Extract<PushData, { type: 'cloud_agent_session' }> {
  const raiseId = normalizedRaiseId(row.raiseId);
  return {
    type: 'cloud_agent_session',
    cliSessionId: row.sessionId,
    category: 'attention',
    attentionKind: row.kind,
    ...(raiseId === null ? {} : { raiseId }),
    ...(row.prUrl === null ? {} : { prUrl: row.prUrl }),
    ...(row.organizationId === null ? {} : { organizationId: row.organizationId }),
  };
}

async function notificationContentForRow(row: NeedsInputNotificationRow) {
  if (row.previews === NOTIFICATION_PREVIEW_MODES[1]) {
    return { title: row.title, body: i18n.t('agentChat.questionCard.title') };
  }
  const { genericPushContentForPushData } = await import('@kilocode/notifications/i18n');
  return genericPushContentForPushData(pushDataForRow(row), getLanguageSnapshot());
}

function reportFailure(operation: 'publish' | 'dismiss', error: unknown): void {
  captureTelemetry({
    level: 'warning',
    error,
    tags: {
      'error.subsystem': 'notifications',
      'error.operation': `needs_input_${operation}`,
    },
  });
}

const reportDismissFailure = (error: unknown): void => {
  reportFailure('dismiss', error);
};

/**
 * Whether the OS lets the app post a notification now. The user can turn
 * notifications off in Settings at any time, and iOS then rejects every local
 * schedule (`UNErrorDomain` 2003, "Source is not authorized"). That is the
 * user's choice, not a failure, so the caller skips the post without a report.
 * A failed permission read is reported and also skips the post.
 */
async function canPostNotifications(): Promise<boolean> {
  try {
    const { status } = await Notifications.getPermissionsAsync();
    return status === Notifications.PermissionStatus.GRANTED;
  } catch (error) {
    reportFailure('publish', error);
    return false;
  }
}

/**
 * Post one raise. A rejected schedule is reported and swallowed: the app-owned
 * carrier must never crash the mount that owns it. Returns whether the post
 * reached the OS, so the caller does not remember a raise that never appeared.
 *
 * `replacesPosted` marks a post that replaces a notification already on screen
 * (the plan's `updates`). Such a post must update it quietly in every dimension
 * the app controls, so it carries `sound: false` and drops the time-sensitive
 * interruption level. `ExpoNotificationBuilder.applySoundsAndVibrations` then
 * builds it silent — which suppresses Android 8+'s channel sound too, since
 * Android replays the channel's sound on every `notify` of an existing
 * notification. iOS reads the same field and stays quiet as well.
 */
async function publishRow({
  row,
  replacesPosted,
  epoch,
  entry,
}: {
  row: NeedsInputNotificationRow;
  replacesPosted: boolean;
  epoch: number;
  entry: PostedNeedsInputEntry;
}): Promise<boolean> {
  const data = pushDataForRow(row);
  const identifier = notificationIdentifierForSession(row.sessionId);
  const isCurrent = (): boolean =>
    epoch === getNeedsInputPresentationEpoch() &&
    entry.row === row &&
    getPostedNeedsInputEntry(row.sessionId) === entry;
  if (!isCurrent()) {
    return false;
  }
  const content = await notificationContentForRow(row).catch((error: unknown) => {
    reportFailure('publish', error);
    return null;
  });
  if (content === null || !isCurrent()) {
    return false;
  }
  // A reply's result left under a push's identifier belongs to the raise this
  // post replaces, so it goes before the new raise is shown beside it.
  await retireNeedsInputReplyResult(row.sessionId, reportDismissFailure);
  if (!isCurrent()) {
    return false;
  }
  try {
    await Notifications.scheduleNotificationAsync({
      identifier,
      content: {
        title: content.title,
        body: content.body,
        data,
        ...(normalizedRaiseId(row.raiseId) === null
          ? {}
          : {
              categoryIdentifier: needsInputCategoryId({
                kind: row.kind,
                hasPr: row.prUrl !== null,
              }),
            }),
        ...(replacesPosted ? { sound: false } : { interruptionLevel: 'timeSensitive' as const }),
      },
      // A channel-aware trigger delivers immediately on both platforms: Android
      // routes to the shared attention channel, iOS reads it as a null trigger.
      trigger: { channelId: androidChannelIdForPushData(data) },
    });
    if (epoch !== getNeedsInputPresentationEpoch()) {
      // The account boundary landed while the schedule was in flight, after its
      // dismissal sweep: remove the old account's notification now, unless the
      // next account already confirmed its own post under this identifier.
      if (getPostedNeedsInputEntry(row.sessionId)?.posted !== true) {
        try {
          await Notifications.dismissNotificationAsync(identifier);
        } catch (error) {
          reportFailure('dismiss', error);
        }
      }
      return false;
    }
    if (!isCurrent()) {
      // An OS-absent read during an in-place update replaced this attempt's
      // entry with the marker-cleared successor while the schedule was in
      // flight. The post just landed, so adopt that successor as confirmed
      // instead of stranding the delivered replacement as absent.
      const current = getPostedNeedsInputEntry(row.sessionId);
      if (current?.row === row && postedNeedsInputEntryFollowsOsAbsent(current, entry)) {
        markNeedsInputPosted(row.sessionId, row, current);
        return true;
      }
      // An external clear or newer plan took over while the schedule was in
      // flight; never resurrect its marker from this stale attempt. Remove the
      // stale notification only when nothing now owns the identifier: a clear
      // keeps the planner row while an answer result may use this identifier,
      // and a newer row or attempt owns its own schedule.
      if (current === undefined) {
        try {
          await Notifications.dismissNotificationAsync(identifier);
        } catch (error) {
          reportFailure('dismiss', error);
        }
      }
      return false;
    }
    markNeedsInputPosted(row.sessionId, row, entry);
    return true;
  } catch (error) {
    reportFailure('publish', error);
    return false;
  }
}

async function dismissIdentifier(identifier: string, clearPosted = true): Promise<boolean> {
  const epoch = getNeedsInputPresentationEpoch();
  const postedSession = needsInputSessionOfIdentifier(identifier);
  const entryBefore = postedSession === null ? undefined : getPostedNeedsInputEntry(postedSession);
  try {
    await Notifications.dismissNotificationAsync(identifier);
    if (postedSession !== null && epoch === getNeedsInputPresentationEpoch()) {
      // A newer overlapping plan may have staged or posted another row for this
      // session while the dismissal was in flight; only clear what this
      // attempt still owns. A clear or OS-absent read that only dropped the
      // marker keeps the same row and must not strand the dismissal.
      const current = getPostedNeedsInputEntry(postedSession);
      const stillOwns =
        current === entryBefore ||
        (entryBefore !== undefined &&
          current !== undefined &&
          current.row === entryBefore.row &&
          postedNeedsInputEntrySequence(current) === postedNeedsInputEntrySequence(entryBefore)) ||
        (current === undefined && entryBefore?.row === null);
      if (!stillOwns) {
        return true;
      }
      if (clearPosted) {
        dropPostedNeedsInputNotification(postedSession);
      }
      await retireNeedsInputReplyResult(postedSession, reportDismissFailure);
    }
    return true;
  } catch (error) {
    reportFailure('dismiss', error);
    return false;
  }
}

/**
 * Retire the app-owned notification for a raise the user answered somewhere
 * other than its own action — the in-place widget Approve. The mount that
 * re-plans the posted set is not mounted on that headless path, and a widget
 * press posts no result notification the way the notification's own Approve
 * does, so without this the shade keeps presenting the answered session as
 * needs-input with its Approve action.
 *
 * Awaited by the caller: the headless task ends with its promise, and a
 * dismissal that never lands leaves the stale raise behind. A rejection is
 * reported and swallowed, exactly like a plan's dismissal.
 */
export async function dismissNeedsInputNotification(kiloSessionId: string): Promise<void> {
  await dismissIdentifier(notificationIdentifierForSession(kiloSessionId));
}

/**
 * Apply a plan. Every dismissal is issued before the first post, so a
 * dismiss/publish pair for one identifier ends with the notification posted.
 * Every native call is reported and swallowed, so the returned promise never
 * rejects; the result names the operations that actually landed.
 */
export async function applyNeedsInputNotifications(
  plan: NeedsInputNotificationPlan
): Promise<NeedsInputNotificationApplyResult> {
  const epoch = getNeedsInputPresentationEpoch();
  // Stage every publish attempt before the first await so a boundary clear or a
  // newer plan during the dismissal/permission awaits invalidates this attempt
  // instead of letting it resurrect a stale row.
  const updates = new Set(plan.updates);
  const publishEntries = new Map<NeedsInputNotificationRow, PostedNeedsInputEntry>();
  const replacedEntries = new Map<
    NeedsInputNotificationRow,
    { entry: PostedNeedsInputEntry; previous: PostedNeedsInputEntry | undefined }
  >();
  for (const row of plan.publish) {
    const previous = getPostedNeedsInputEntry(row.sessionId);
    const entry = stageNeedsInputPublish(row, updates.has(row.sessionId));
    publishEntries.set(row, entry);
    if (entry !== previous) {
      replacedEntries.set(row, { entry, previous });
    }
  }
  const discardUnpublishedStaged = (
    publishedRows: Set<NeedsInputNotificationRow>,
    dismissedIdentifiers: Set<string>
  ): void => {
    if (epoch !== getNeedsInputPresentationEpoch()) {
      return;
    }
    for (const [row, { entry, previous }] of replacedEntries) {
      if (!publishedRows.has(row) && getPostedNeedsInputEntry(row.sessionId) === entry) {
        const identifier = notificationIdentifierForSession(row.sessionId);
        discardPostedNeedsInputPublish(row.sessionId, entry);
        if (!dismissedIdentifiers.has(identifier) && previous !== undefined) {
          restorePostedNeedsInputEntry(row.sessionId, previous);
        }
      }
    }
  };
  // A session this plan both dismisses and re-publishes has its optimistic row
  // already staged, so the dismissal must not clear it before the post decides
  // the outcome.
  const deferredClears = new Map<string, PostedNeedsInputEntry | undefined>();
  for (const row of plan.publish) {
    if (
      plan.dismiss.some(identifier => needsInputSessionOfIdentifier(identifier) === row.sessionId)
    ) {
      deferredClears.set(row.sessionId, publishEntries.get(row));
    }
  }
  const settleDeferredClears = (publishedSessions: Set<string>): void => {
    if (epoch !== getNeedsInputPresentationEpoch()) {
      return;
    }
    for (const [sessionId, stagedEntry] of deferredClears) {
      const entry = getPostedNeedsInputEntry(sessionId);
      if (
        !publishedSessions.has(sessionId) &&
        entry !== undefined &&
        (entry === stagedEntry || entry.row === null)
      ) {
        dropPostedNeedsInputNotification(sessionId);
      }
    }
  };
  // Every dismissal settles before the first post, so a dismiss/publish pair
  // for one identifier ends posted. Within each phase independent sessions run
  // concurrently; results stay in plan order regardless of completion order.
  const dismissalResults = await Promise.all(
    plan.dismiss.map(async identifier => {
      const sessionId = needsInputSessionOfIdentifier(identifier);
      const deferred = sessionId !== null && deferredClears.has(sessionId);
      return {
        identifier,
        dismissed: await dismissIdentifier(identifier, !deferred),
      };
    })
  );
  const dismissed = dismissalResults
    .filter(result => result.dismissed)
    .map(result => result.identifier);
  const dismissedIdentifiers = new Set(dismissed);
  const published: NeedsInputNotificationRow[] = [];
  // A skipped post is not remembered, so the next plan posts it once the user
  // allows notifications again.
  if (plan.publish.length === 0 || !(await canPostNotifications())) {
    if (epoch === getNeedsInputPresentationEpoch()) {
      discardUnpublishedStaged(new Set(), dismissedIdentifiers);
      settleDeferredClears(new Set());
    }
    return { published, dismissed };
  }
  if (epoch !== getNeedsInputPresentationEpoch()) {
    return { published, dismissed };
  }
  const publicationResults = await Promise.all(
    plan.publish.map(async row => {
      const entry = publishEntries.get(row);
      const didPublish =
        entry !== undefined &&
        (await publishRow({
          row,
          replacesPosted: entry.posted,
          epoch,
          entry,
        }));
      return { row, didPublish };
    })
  );
  for (const result of publicationResults) {
    if (result.didPublish) {
      published.push(result.row);
    }
  }
  discardUnpublishedStaged(new Set(published), dismissedIdentifiers);
  settleDeferredClears(new Set(published.map(row => row.sessionId)));
  return { published, dismissed };
}

/** What the caller committed optimistically, paired with the applier's result. */
export type NeedsInputApplyCorrection = {
  /**
   * The plan the applier ran, minus `updates`: a correction undoes posts and
   * dismissals, and never needs to know which posts replaced a raise.
   */
  plan: Pick<NeedsInputNotificationPlan, 'publish' | 'dismiss'>;
  /** Every row the optimistic commit removed from the notified set. */
  dropped: readonly NeedsInputNotificationRow[];
  result: NeedsInputNotificationApplyResult;
};

/**
 * Correct the caller's optimistically committed notified set with what the
 * native layer actually did. The caller commits the whole plan before the
 * native calls resolve, so an immediate re-plan does not re-post what is
 * already on its way; this undoes the operations that failed so the next plan
 * retries them.
 *
 * A failed dismissal is put back: its notification is still on screen. A failed
 * post is dropped, and — because a re-publish replaces its previous row under the
 * same identifier — the previous row comes back instead when the post never
 * landed: the old notification is still on screen, and the memory has to keep
 * the row so a later plan where the raise clears can dismiss it. A failed
 * brand-new raise had no previous row, so nothing is restored. A later plan's
 * row for the same session is matched by identity, never dropped here.
 */
export function reconcileNotifiedAfterApply(
  notified: readonly NeedsInputNotificationRow[],
  correction: NeedsInputApplyCorrection
): NeedsInputNotificationRow[] {
  const { plan, dropped, result } = correction;
  const dismissed = new Set(result.dismissed);
  const published = new Set(result.published);
  // The exact rows this plan posted that never reached the OS.
  const failedPosts = new Set(plan.publish.filter(row => !published.has(row)));
  const failedPublishSessionIds = new Set([...failedPosts].map(row => row.sessionId));
  const kept = notified.filter(row => !failedPosts.has(row));
  const restored = dropped.filter(row => {
    const identifier = notificationIdentifierForSession(row.sessionId);
    if (dismissed.has(identifier)) {
      return false;
    }
    if (kept.some(current => current.sessionId === row.sessionId)) {
      return false;
    }
    return plan.dismiss.includes(identifier) || failedPublishSessionIds.has(row.sessionId);
  });
  return [...restored, ...kept];
}
