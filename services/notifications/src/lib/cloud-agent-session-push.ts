import { presenceContextForCliSession, presenceContextForPlatform } from '@kilocode/event-service';
import {
  NOTIFICATION_PREFERENCE_DEFAULTS,
  SESSION_READY_I18N_KEY,
  classifyCloudAgentSessionPush,
  cloudAgentSessionCategorySchema,
  needsInputAttentionKindForStatus,
  notificationPreferenceCategoryForPushData,
  sendCloudAgentSessionNotificationInputSchema,
  sendSessionReadyNotificationInputSchema,
  type CloudAgentSessionCategory,
  type DispatchPushInput,
  type DispatchPushOutcome,
  type PushData,
  type PushNotificationCategory,
  type SendCloudAgentSessionNotificationParams,
  type SendCloudAgentSessionNotificationResult,
  type SendSessionReadyNotificationParams,
  type SendSessionReadyNotificationResult,
} from '@kilocode/notifications';
import { pushFallbackCopy } from '@kilocode/notifications/i18n';

import { toDiagnosticError } from './diagnostic-error';

const PREFERENCE_LOOKUP_FAILED_EVENT = 'cloud_agent_session_push_preference_lookup_failed';

type CloudAgentNotificationSession = {
  title: string | null;
  organizationId: string | null;
  /**
   * The session's pull request, if it has one. Rides on the attention push
   * `data` so the notification's Open PR action knows where to land; `null`
   * for a session with no PR (and for every status push).
   */
  prUrl: string | null;
  /**
   * The stored status and its own time. A waiting row names the raise its
   * attention push presents (see `raiseIdForWaitingRow`), so the app can
   * refuse an answer meant for a raise that already moved on. Absent on a row
   * that never carried a status.
   */
  status?: string | null;
  statusUpdatedAt?: string | Date | null;
};

/**
 * The raise a waiting session row presents, in the payload's ISO form, or null
 * when the row is not waiting or carries no status time.
 *
 * The payload crosses to the device as JSON, so a stored `Date` is serialized
 * explicitly; a row written by a server path that reused a stored time keeps
 * that instant. A raise cannot be named from a status alone, so a row without
 * its time yields null and the payload keeps the older shape.
 */
export function raiseIdForWaitingRow(row: {
  status?: string | null;
  statusUpdatedAt?: string | Date | null;
}): string | null {
  const status = row.status ?? null;
  if (needsInputAttentionKindForStatus(status) === null) {
    return null;
  }
  const at = row.statusUpdatedAt ?? null;
  if (at === null) {
    return null;
  }
  const time = at instanceof Date ? at.getTime() : Date.parse(at);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Per-category preference columns, shared with the rest of the notification pipeline. */
export type UserNotificationPreferences = {
  agentPushEnabled: boolean;
  agentAttentionEnabled: boolean;
  sessionStatusEnabled: boolean;
  balanceAlertsEnabled: boolean;
  spendAlertsEnabled: boolean;
  securityFindingsEnabled: boolean;
};

/** Default-on value used when a preference read returns no row. */
export const DEFAULT_USER_NOTIFICATION_PREFERENCES: UserNotificationPreferences = {
  agentPushEnabled: NOTIFICATION_PREFERENCE_DEFAULTS.agentUpdates,
  agentAttentionEnabled: NOTIFICATION_PREFERENCE_DEFAULTS.agentAttention,
  sessionStatusEnabled: NOTIFICATION_PREFERENCE_DEFAULTS.sessionStatus,
  balanceAlertsEnabled: NOTIFICATION_PREFERENCE_DEFAULTS.balanceAlerts,
  spendAlertsEnabled: NOTIFICATION_PREFERENCE_DEFAULTS.spendAlerts,
  securityFindingsEnabled: NOTIFICATION_PREFERENCE_DEFAULTS.securityFindings,
};

/** Preference flag for each canonical push-gating category. */
const PREFERENCE_FLAG_BY_CATEGORY = {
  agentAttention: 'agentAttentionEnabled',
  sessionStatus: 'sessionStatusEnabled',
  balanceAlerts: 'balanceAlertsEnabled',
  spendAlerts: 'spendAlertsEnabled',
  securityFindings: 'securityFindingsEnabled',
} as const satisfies Record<PushNotificationCategory, keyof UserNotificationPreferences>;

/**
 * Resolve the canonical category for a push payload and read its preference
 * flag. Kinds without a settings category are never gated.
 */
export function isPushDataPreferenceEnabled(
  prefs: UserNotificationPreferences,
  data: PushData
): boolean {
  const category = notificationPreferenceCategoryForPushData(data);
  return category === null || prefs[PREFERENCE_FLAG_BY_CATEGORY[category]];
}

const TITLE_MAX_LENGTH = 80;

export function sanitizeTitle(title: string | null | undefined): string | null {
  if (title == null) return null;
  const collapsed = title.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return null;
  const codePoints = Array.from(collapsed);
  if (codePoints.length <= TITLE_MAX_LENGTH) return collapsed;
  return `${codePoints.slice(0, TITLE_MAX_LENGTH - 3).join('')}...`;
}

export type DispatchCloudAgentSessionPushDeps = {
  getSession: (
    userId: string,
    cliSessionId: string
  ) => Promise<CloudAgentNotificationSession | null>;
  hasOrganizationAccess: (userId: string, organizationId: string) => Promise<boolean>;
  /**
   * Read the user's notification preferences. A throw fails closed
   * (no push). `null` = successful read that returned no row, which is
   * default-on for every category.
   */
  readPreferences: (userId: string) => Promise<UserNotificationPreferences | null>;
  dispatchPush: (input: DispatchPushInput) => Promise<DispatchPushOutcome>;
};

type SessionPushContent = {
  presenceContext: string | null;
  idempotencyKey: string;
  title: string;
  body: string;
  category: CloudAgentSessionCategory;
  /**
   * Which answer the waiting agent wants. Only emitted on an attention push;
   * absent when the producer did not classify the raise (the read site falls
   * back to `unknown`).
   */
  attentionKind?: SendCloudAgentSessionNotificationParams['attentionKind'];
  /** The session's PR. Only emitted on an attention push that has one. */
  prUrl?: string;
  i18nKey?: string;
  i18nParams?: Record<string, string>;
};

async function dispatchSessionPush(
  userId: string,
  cliSessionId: string,
  buildContent: (session: CloudAgentNotificationSession) => SessionPushContent,
  preferenceData: PushData,
  deps: DispatchCloudAgentSessionPushDeps
): Promise<SendCloudAgentSessionNotificationResult> {
  // Preferences depend only on the user id, so start that read alongside the
  // session lookup instead of paying for two sequential round trips. The read
  // promise never rejects: a rejection is observed here exactly once, logged
  // with bounded diagnostics, and carried as a failure flag so early returns
  // and a failed session lookup cannot leak an unhandled rejection.
  const preferencesPromise = (async (): Promise<
    { ok: true; prefs: UserNotificationPreferences } | { ok: false }
  > => {
    try {
      const row = await deps.readPreferences(userId);
      return { ok: true, prefs: row ?? DEFAULT_USER_NOTIFICATION_PREFERENCES };
    } catch (error) {
      const diagnostic = toDiagnosticError('preference_lookup', error);
      console.warn(PREFERENCE_LOOKUP_FAILED_EVENT, {
        event: PREFERENCE_LOOKUP_FAILED_EVENT,
        stage: diagnostic.stage,
        errorClass: diagnostic.errorClass,
        error: diagnostic.message,
      });
      return { ok: false };
    }
  })();

  const session = await deps.getSession(userId, cliSessionId);

  if (!session) {
    return { dispatched: false, reason: 'missing_session' };
  }

  if (
    session.organizationId &&
    !(await deps.hasOrganizationAccess(userId, session.organizationId))
  ) {
    return { dispatched: false, reason: 'missing_session' };
  }

  // Per-category preference gate. Fail-closed: a read throw is treated
  // as a transport-level failure and surfaced as `dispatch_failed` (the
  // existing failure reason on this RPC).
  const preferences = await preferencesPromise;
  if (!preferences.ok) {
    return { dispatched: false, reason: 'dispatch_failed' };
  }
  if (!isPushDataPreferenceEnabled(preferences.prefs, preferenceData)) {
    return { dispatched: false, reason: 'suppressed_preference' };
  }

  const content = buildContent(session);
  // The raise this attention push presents, named by the session row's own
  // status time so the app answers that raise and never one that replaced it.
  // Status pushes carry none, and a non-waiting row names nothing.
  const raiseId = content.category === 'attention' ? raiseIdForWaitingRow(session) : null;
  const outcome = await deps.dispatchPush({
    userId,
    presenceContext: content.presenceContext,
    idempotencyKey: content.idempotencyKey,
    badge: null,
    push: {
      title: content.title,
      body: content.body,
      ...(content.i18nKey !== undefined && {
        i18nKey: content.i18nKey,
        i18nParams: content.i18nParams,
      }),
      // ponytail: `category` is always set on the emitted pushData so the
      // mobile deep-link handler can dispatch on attention vs. status
      // without a second round-trip. The default covers the rolling-deploy
      // window in which old producers omit the `category` field.
      data: {
        type: 'cloud_agent_session',
        cliSessionId,
        category: content.category,
        // The session's organization rides on every push, attention or
        // status, so a tap can switch the app before it opens the session.
        // Absent for a Personal session (the session row has no
        // organization_id), which leaves the app on Personal.
        ...(session.organizationId != null && { organizationId: session.organizationId }),
        // Raise detail rides only on an attention push: an ordinary status
        // push keeps the exact pre-existing `data` shape. An old producer
        // that omits `attentionKind` still sends `category`, and the extras
        // read site defaults the kind to `unknown`.
        ...(content.category === 'attention' && {
          ...(content.attentionKind !== undefined && { attentionKind: content.attentionKind }),
          // The raise this push presents (see above), so the app answers it
          // and not a raise that replaced it before the tap.
          ...(raiseId !== null && { raiseId }),
          // The payload's `prUrl` is a usable URL or absent: an empty value
          // would fail the payload schema on the device and cost the whole
          // notification its route and actions, not just the Open PR action.
          ...(content.prUrl ? { prUrl: content.prUrl } : {}),
        }),
      },
      sound: 'default',
      priority: 'high',
    },
  } satisfies DispatchPushInput);

  if (outcome.kind === 'failed') {
    return { dispatched: false, reason: 'dispatch_failed' };
  }

  return { dispatched: true };
}

export async function dispatchCloudAgentSessionPush(
  params: SendCloudAgentSessionNotificationParams,
  deps: DispatchCloudAgentSessionPushDeps
): Promise<SendCloudAgentSessionNotificationResult> {
  const parsed = sendCloudAgentSessionNotificationInputSchema.parse(params);
  // Absent `category` is a status push: the shared classifier applies the
  // schema default, so the preference gate below cannot disagree with the
  // push kind and the history category.
  const category: CloudAgentSessionCategory = classifyCloudAgentSessionPush(parsed);
  return dispatchSessionPush(
    parsed.userId,
    parsed.cliSessionId,
    session => {
      const title = sanitizeTitle(session.title) ?? 'Agent session';
      return {
        presenceContext: parsed.suppressIfViewingSession
          ? presenceContextForCliSession(parsed.cliSessionId)
          : null,
        idempotencyKey: `cloud-agent:${parsed.cliSessionId}:${parsed.executionId}`,
        title,
        body: parsed.body,
        // The session title is user-authored; it passes through the catalog
        // title template as a param. The body is the translated system copy.
        i18nKey: parsed.i18nKey,
        i18nParams:
          parsed.i18nKey !== undefined
            ? { ...(parsed.i18nParams ?? {}), sessionTitle: title }
            : undefined,
        category,
        // Emitted into `data` only for an attention push (see
        // `dispatchSessionPush`); inert on the status path.
        attentionKind: parsed.attentionKind,
        prUrl: session.prUrl ?? undefined,
      };
    },
    { type: 'cloud_agent_session', cliSessionId: parsed.cliSessionId, category },
    deps
  );
}

// Re-export so call sites that already imported the schema name continue
// to compile; no behavioural change.
export { cloudAgentSessionCategorySchema };

/**
 * Push sent when a CLI session first registers with session-ingest, telling
 * the user they can take over the session from their phone. Suppressed while
 * the user is actively in the mobile app (they already see the session list).
 *
 * Session-ready is always a status notification (the session is up; nothing
 * demands user attention), so it gates on `sessionStatusEnabled`.
 */
export async function dispatchSessionReadyPush(
  params: SendSessionReadyNotificationParams,
  deps: DispatchCloudAgentSessionPushDeps
): Promise<SendSessionReadyNotificationResult> {
  const parsed = sendSessionReadyNotificationInputSchema.parse(params);
  return dispatchSessionPush(
    parsed.userId,
    parsed.cliSessionId,
    session => {
      const title =
        sanitizeTitle(parsed.title ?? null) ?? sanitizeTitle(session.title) ?? 'Kilo session ready';
      const i18nKey = SESSION_READY_I18N_KEY;
      const i18nParams = { sessionTitle: title };
      return {
        presenceContext: presenceContextForPlatform('app'),
        idempotencyKey: `cloud-agent:${parsed.cliSessionId}:session-ready`,
        ...pushFallbackCopy({
          data: {
            type: 'cloud_agent_session',
            cliSessionId: parsed.cliSessionId,
            category: 'status',
          },
          i18nKey,
          i18nParams,
        }),
        i18nKey,
        i18nParams,
        category: 'status',
      };
    },
    { type: 'cloud_agent_session', cliSessionId: parsed.cliSessionId, category: 'status' },
    deps
  );
}
