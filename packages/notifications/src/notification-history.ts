import {
  NOTIFICATION_CATEGORY_KEYS,
  type NotificationCategoryKey,
} from './notification-categories';
import { classifyCloudAgentSessionPush, type PushData } from './push-data';

/**
 * Notification-settings categories a recorded push can belong to. These are the
 * per-category keys the settings screen toggles, so a history row filters by
 * exactly the category whose switch governs that push.
 */
export type NotificationHistoryCategory = Exclude<
  NotificationCategoryKey,
  'chatMessages' | 'agentUpdates' | 'kiloclawActivity'
>;

export const NOTIFICATION_HISTORY_CATEGORIES: readonly NotificationHistoryCategory[] =
  NOTIFICATION_CATEGORY_KEYS.filter(
    (key): key is NotificationHistoryCategory =>
      key !== 'chatMessages' && key !== 'agentUpdates' && key !== 'kiloclawActivity'
  );

/**
 * How long a history row stays readable and stored. The worker prune and the
 * query window both read this, so a row never appears in the list after the
 * prune's cutoff nor disappears from it before the retention promise ends.
 */
export const NOTIFICATION_HISTORY_RETENTION_DAYS = 90;

export const NOTIFICATION_HISTORY_RETENTION_MS =
  NOTIFICATION_HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Rows per page of the history query. */
export const NOTIFICATION_HISTORY_DEFAULT_PAGE_SIZE = 30;

/** Marks a push kind that never becomes a history row. */
const NOT_RECORDED = Symbol('notificationHistory.notRecorded');

/** Resolve the settings category that gates one push kind. */
type PushHistoryRule = (data: PushData) => NotificationHistoryCategory | null;

type PushHistoryDecision = PushHistoryRule | typeof NOT_RECORDED;

type PushHistoryDecisions = Record<PushData['type'], PushHistoryDecision>;

/**
 * One history decision per push kind. A kind is recorded only when the push
 * carries something the user can reopen from a list, and every recorded kind
 * has one settings category except briefings, which have none.
 *
 * Every other kind is an OS-only surface (glanceable aggregate, Live Activity,
 * followed-session update, widget data) with no message to read back, so it
 * carries the `NOT_RECORDED` decision.
 *
 * The table is total over `PushData['type']`, so a new variant fails typecheck
 * here until it has a history decision, as `GENERIC_BODY_LEAF_BY_TYPE` in
 * `push-copy.ts` does for the generic preview body.
 *
 * This map is the only place a decision is declared: the exported list and the
 * resolver both derive from it, so adding a kind here is the whole change.
 */
const PUSH_HISTORY_DECISIONS = {
  // A needs-input raise is gated by `agentAttention`; a status/ready push by
  // `sessionStatus`. The shared classifier applies the schema default, so an
  // omitted category is a status push here too.
  cloud_agent_session: (data: PushData) =>
    classifyCloudAgentSessionPush(data) === 'attention' ? 'agentAttention' : 'sessionStatus',
  low_balance: () => 'balanceAlerts',
  spend_alert: () => 'spendAlerts',
  security_finding: () => 'securityFindings',
  security_lifecycle: () => 'securityFindings',
  // Briefings have no settings category; they appear under All only.
  agent_briefing: () => null,
  // The notice email is the durable record of an account-security event, and
  // the push has no settings category: it cannot be turned off.
  account_security: NOT_RECORDED,
  active_agents_glanceable: NOT_RECORDED,
  session_live_update: NOT_RECORDED,
} satisfies PushHistoryDecisions;

/**
 * The same table read by an arbitrary string. A payload reaches the worker
 * unparsed, so its kind may be one this build does not hold; the open map
 * answers `undefined` for it.
 */
const PUSH_HISTORY_DECISION_BY_TYPE: Readonly<Record<string, PushHistoryDecision | undefined>> =
  PUSH_HISTORY_DECISIONS;

/** The kind when its decision is a rule, never otherwise. */
type RecordedPushKind<Kind extends PushData['type']> =
  (typeof PUSH_HISTORY_DECISIONS)[Kind] extends typeof NOT_RECORDED ? never : Kind;

/** The kinds whose decision is a rule: exactly the kinds that become a row. */
export type RecordedNotificationPushType = {
  [Kind in PushData['type']]: RecordedPushKind<Kind>;
}[PushData['type']];

/**
 * True for the push kinds that become a history row.
 *
 * The map is total over `PushData['type']`, but a payload reaches the worker
 * unparsed, so the kind need not be one of them. The own-key check admits any
 * string and rejects a name the table does not own (an inherited
 * `Object.prototype` property, for one); the value test then rejects both a
 * kind this build does not hold and the `NOT_RECORDED` sentinel keys.
 */
function isRecordedNotificationPush(type: string): type is RecordedNotificationPushType {
  if (!Object.hasOwn(PUSH_HISTORY_DECISIONS, type)) return false;
  return typeof PUSH_HISTORY_DECISION_BY_TYPE[type] === 'function';
}

export const RECORDED_NOTIFICATION_PUSH_TYPES: readonly RecordedNotificationPushType[] =
  Object.keys(PUSH_HISTORY_DECISIONS).filter(isRecordedNotificationPush);

/**
 * Push kinds the apps no longer have a product for and whose recorded rows are
 * hidden from notification history. Kept as an explicit denylist so a kind
 * introduced by a newer server during a rolling deploy is still preserved.
 */
export const RETIRED_NOTIFICATION_PUSH_TYPES = [
  'chat.message',
  'instance-lifecycle',
  'scheduled-action',
] as const;

/** Whether a push or a recorded row belongs to a kind the apps retired. */
export function isRetiredPushType(pushType: string): boolean {
  return (RETIRED_NOTIFICATION_PUSH_TYPES as readonly string[]).includes(pushType);
}

/** One history row's content, derived from the push it came from. */
export type NotificationHistoryEntry = {
  pushType: RecordedNotificationPushType;
  /** Settings key the push belongs to; null for briefings, which have none. */
  category: NotificationHistoryCategory | null;
};

/**
 * Resolve the history entry for a push, or `null` when the kind is not recorded.
 *
 * The category must match the preference that gates the dispatch, or a row
 * would sit under a switch that never controlled it.
 */
export function notificationHistoryEntryForPushData(
  data: PushData
): NotificationHistoryEntry | null {
  if (!isRecordedNotificationPush(data.type)) return null;
  return {
    pushType: data.type,
    category: PUSH_HISTORY_DECISIONS[data.type](data),
  };
}
