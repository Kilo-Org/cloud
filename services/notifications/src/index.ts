import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { timingSafeEqual } from '@kilocode/encryption';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { getWorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  organization_memberships,
  user_activity_tokens,
  user_notification_preferences,
  user_push_tokens,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { readBoundedBody } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  internalAuthAnalyticsSink,
  observeInternalAuth,
  type InternalAuthAnalyticsBinding,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  LOCAL_STS_ISSUER,
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  inspectBearerScope,
  type BearerInspection,
  type InternalReceiverEnv,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { useWorkersLogger } from 'workers-tagged-logger';

import {
  glanceableScopeRefreshRequestSchema,
  internalDispatchRequestSchema,
  markBadgeReadInputSchema,
  NOTIFICATIONS_DISPATCH_PATH,
  NOTIFICATIONS_GLANCEABLE_REFRESH_PATH,
  NOTIFICATION_PREFERENCE_COLUMNS,
  refreshGlanceableSessionsInputSchema,
  type RefreshGlanceableSessionsParams,
  type ClearBadgeBucketForUserInput,
  type ClearBadgeBucketForUserOutput,
  type SendAgentSessionNotificationParams,
  type SendAgentSessionNotificationResult,
  type SendCloudAgentSessionNotificationParams,
  type SendCloudAgentSessionNotificationResult,
  type SendSessionReadyNotificationParams,
  type SendSessionReadyNotificationResult,
  type ListBadgesResponse,
  type MarkBadgeReadResponse,
} from '@kilocode/notifications';

import {
  authMiddleware,
  badgeRoutes,
  notificationsUserGate,
  userBearerEnv,
  type AuthContext,
} from './auth';
import {
  dispatchAgentSessionNotificationPush,
  type DispatchAgentSessionNotificationPushDeps,
} from './lib/agent-session-notification-push';
import {
  dispatchCloudAgentSessionPush,
  dispatchSessionReadyPush,
  type DispatchCloudAgentSessionPushDeps,
  type UserNotificationPreferences,
} from './lib/cloud-agent-session-push';
import { diagnosticMessageAcrossRpc, withDiagnosticStage } from './lib/diagnostic-error';
import { dispatchInternalPushCore } from './lib/internal-dispatch-push';
import {
  NOTIFICATION_HISTORY_PRUNE_CRON,
  pruneNotificationHistory,
} from './lib/notification-history-prune';
import { queue } from './queue-consumer';
import {
  logCredentialRefused,
  logSecretUnavailable,
  readNotificationsSecret,
  secretRefusal,
  secretsSourceLabel,
  type GuardRoute,
} from './secrets';

import type { NotificationChannelDO } from './dos/NotificationChannelDO';

export { NotificationChannelDO, NotificationChannelSqlDO } from './dos/NotificationChannelDO';

/**
 * The channel namespace a request routes to. Stage 3a binds
 * `NOTIFICATION_CHANNEL_DO` to the SQLite class, so every call lands on it with
 * no rollout variable. `NOTIFICATION_CHANNEL_SQL_DO` stays bound as a zero-cost
 * alias until Stage 3b, so a Stage 2 isolate waking during the deferred cutover
 * window still resolves its SQLite forwarding destination.
 */
type ChannelRouteEnv = {
  NOTIFICATION_CHANNEL_DO: DurableObjectNamespace<NotificationChannelDO>;
};

function getNotificationChannelStub(
  env: ChannelRouteEnv,
  userId: string
): DurableObjectStub<NotificationChannelDO> {
  return env.NOTIFICATION_CHANNEL_DO.get(env.NOTIFICATION_CHANNEL_DO.idFromName(userId));
}

const ALLOWED_ORIGINS = ['https://kilo.ai', 'https://app.kilo.ai', 'http://localhost:3000'];

// The production overlay supplies these optional settings. Session Ingest tests
// also compile this Worker with their own ambient Env, without the overlay.
type NotificationsReceiverEnv = Env &
  InternalReceiverEnv & {
    INTERNAL_AUTH_COUNTER?: InternalAuthAnalyticsBinding;
  };

const app = new Hono<{ Bindings: NotificationsReceiverEnv; Variables: AuthContext }>();

// ── Structured logging context ──────────────────────────────────────────
// Establishes AsyncLocalStorage context so all downstream logs (including
// tags set by the auth middleware) propagate through the request.
// Cast needed: workers-tagged-logger@1.0.0 was built against an older Hono.
app.use('*', useWorkersLogger('notifications') as unknown as MiddlewareHandler);

app.get('/', c => c.json({ ok: true }));

// RFC 9728 metadata that every UTS 401 challenge names; 404 while the Worker accepts no UTS token.
app.get('/.well-known/oauth-protected-resource', c =>
  notificationsUserGate.metadata(userBearerEnv(c.env))
);

app.use(
  '/v1/*',
  cors({
    origin: origin => (ALLOWED_ORIGINS.includes(origin) ? origin : null),
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  })
);
app.use('/v1/*', authMiddleware);

/**
 * Bytes one JSON request may carry. The largest is an internal dispatch that names every recipient
 * of an organization alert, and tens of thousands of user IDs fit.
 */
const MAX_JSON_BODY_BYTES = 1024 * 1024;

/** The JSON of a request, or null when it holds none. */
async function readJsonBody(request: Request): Promise<{ body: unknown } | 'too_large' | null> {
  if (Number(request.headers.get('content-length')) > MAX_JSON_BODY_BYTES) return 'too_large';
  if (request.body === null) return null;
  const read = await readBoundedBody(request.body, MAX_JSON_BODY_BYTES);
  if (!read.ok) return read.reason === 'too_large' ? 'too_large' : null;
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(read.bytes));
    return body === null ? null : { body };
  } catch {
    return null;
  }
}

app.on([...badgeRoutes.badgesRead.methods], badgeRoutes.badgesRead.path, async c => {
  const userId = c.get('callerId');
  const stub = getNotificationChannelStub(c.env, userId);
  const buckets = await stub.listNonZeroBuckets(userId);
  const response = { buckets } satisfies ListBadgesResponse;
  return c.json(response);
});

app.on([...badgeRoutes.badgesWrite.methods], badgeRoutes.badgesWrite.path, async c => {
  const userId = c.get('callerId');
  const read = await readJsonBody(c.req.raw);
  if (read === 'too_large') return c.json({ error: 'Body too large' }, 413);
  const parsedBody = markBadgeReadInputSchema.safeParse(read?.body);
  if (!parsedBody.success) {
    return c.json({ error: 'badgeBucket required' }, 400);
  }
  const stub = getNotificationChannelStub(c.env, userId);
  const badgeCount = await stub.markBucketRead(parsedBody.data.badgeBucket, userId);
  const response = { badgeCount } satisfies MarkBadgeReadResponse;
  return c.json(response);
});

async function hasValidInternalSecret(
  c: {
    req: { header(name: string): string | undefined };
    /** The counter dataset is optional: a deployment without it writes no data points. */
    env: Env & { INTERNAL_AUTH_COUNTER?: InternalAuthAnalyticsBinding };
    executionCtx: SecretsExecutionContext;
  },
  route: Extract<GuardRoute, 'dispatch' | 'glanceable_refresh'>
): Promise<boolean> {
  const provided = c.req.header('X-Internal-Secret');
  const labels = {
    route,
    secret: 'INTERNAL_API_SECRET',
    source: secretsSourceLabel(c.env),
  } as const;
  // A deployment that binds no internal secret (a local run without the binding)
  // has no caller to authorize: refuse it as unauthorized, not as a failed read.
  if (labels.source === 'secrets-store' && c.env.INTERNAL_API_SECRET === undefined) {
    logSecretUnavailable({ ...labels, reason: 'binding_missing' });
    return false;
  }
  let expected: string;
  try {
    expected = await readNotificationsSecret(c.env, 'INTERNAL_API_SECRET', c.executionCtx);
  } catch (error) {
    // Fixed labels only, then the same failure as before reaches the route.
    logSecretUnavailable({ ...labels, reason: secretRefusal(c.env, 'INTERNAL_API_SECRET', error) });
    throw error;
  }
  if (!expected) {
    logSecretUnavailable({ ...labels, reason: 'empty' });
    return false;
  }
  if (!provided) {
    logCredentialRefused({ ...labels, reason: 'missing' });
    return false;
  }
  if (!timingSafeEqual(provided, expected)) {
    logCredentialRefused({ ...labels, reason: 'invalid' });
    return false;
  }
  // Each counter line also becomes one Analytics Engine data point that o11y relays into Axiom
  // (design section 9.4, item 9). This receiver's totals use only the relay lines, not this
  // Worker's own Logpush copies (services/o11y/src/internal-auth-counter.ts).
  const counter = c.env.INTERNAL_AUTH_COUNTER;
  observeInternalAuth(
    'notifications',
    route,
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null),
    internalAuthAnalyticsSink(counter)
  );
  return true;
}

/** The routes the web app calls here: one scope, sent only by the `web` workload. */
const WEB_ROUTES = {
  dispatch: {
    label: 'dispatch',
    scope: STS_NOTIFICATIONS_INTERNAL_CALL.scope,
    workloads: ['web'],
    legacyHeader: 'X-Internal-Secret',
  },
  glanceableRefresh: {
    label: 'glanceable_refresh',
    scope: STS_NOTIFICATIONS_INTERNAL_CALL.scope,
    workloads: ['web'],
    legacyHeader: 'X-Internal-Secret',
  },
} as const satisfies Record<string, InternalRouteContract>;

/**
 * The AI gateway's organization low-balance push (`dispatchLowBalancePush` in
 * `packages/web-shared/src/lib/notifications-worker-client.ts`): the same
 * `/internal/v1/dispatch` path and request shape the web app sends every kind on, but a
 * different registered scope and caller. It admits `kind: 'low_balance'` only: the Gateway
 * holds no shared secret for this route.
 */
const LOW_BALANCE_DISPATCH_ROUTE = {
  label: 'low_balance_dispatch',
  scope: STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH.scope,
  workloads: ['ai-gateway'],
  legacyHeader: 'X-Internal-Secret',
} as const satisfies InternalRouteContract;

const WEB_INTERNAL_ROUTES = [WEB_ROUTES.dispatch, WEB_ROUTES.glanceableRefresh];

const receiverConfig = {
  receiver: 'notifications',
  audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
  // The root metadata is for UTS user tokens. STS discovery has its own resource path.
  resourcePath: '/internal',
} as const;
const internalReceiver = createInternalServiceReceiver({
  ...receiverConfig,
  routes: WEB_INTERNAL_ROUTES,
});

async function internalAdmission(
  c: {
    req: { raw: Request; header(name: string): string | undefined };
    env: NotificationsReceiverEnv;
    executionCtx: SecretsExecutionContext;
  },
  route: (typeof WEB_ROUTES)[keyof typeof WEB_ROUTES],
  bearerInspection?: BearerInspection,
  onStsVerified?: (workload: string) => void
): Promise<Response | null> {
  if (
    c.env.STS_ENVIRONMENT !== 'production' &&
    c.env.WORKER_ENV !== 'production' &&
    c.env.STS_ISSUER !== LOCAL_STS_ISSUER &&
    !c.req.raw.headers.has('authorization')
  ) {
    return (await hasValidInternalSecret(c, route.label))
      ? null
      : Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return internalReceiver.admitSts(c.req.raw, c.env, route, {
    waitUntil: promise => c.executionCtx.waitUntil(promise),
    sink: onStsVerified ? undefined : internalAuthAnalyticsSink(c.env.INTERNAL_AUTH_COUNTER),
    bearerInspection,
    onStsVerified,
  });
}

app.get(internalReceiver.metadataPath, c => {
  const scopes = [WEB_ROUTES.dispatch.scope, LOW_BALANCE_DISPATCH_ROUTE.scope];
  return internalReceiver.stsProtectedResourceMetadata(c.env, { scopes }) ?? c.notFound();
});

// Internal service-to-service dispatch (low-balance + spend-alert +
// security-finding). Intentionally outside `/v1/*` so user-JWT auth
// middleware does not apply.
app.post(NOTIFICATIONS_DISPATCH_PATH, async c => {
  const inspection = inspectBearerScope(c.req.header('authorization') ?? null);
  // The scope hint only selects the verifier; admitSts still checks the exact scope and the
  // exact `ai-gateway` workload.
  const gatewayInspection =
    inspection?.scopeHint === LOW_BALANCE_DISPATCH_ROUTE.scope ? inspection : null;
  let gatewayWorkload: string | undefined;
  // The Gateway contract is admitSts only: the legacy shared secret is never read on this path.
  const refusal =
    gatewayInspection !== null
      ? await internalReceiver.admitSts(c.req.raw, c.env, LOW_BALANCE_DISPATCH_ROUTE, {
          waitUntil: promise => c.executionCtx.waitUntil(promise),
          bearerInspection: gatewayInspection,
          onStsVerified: workload => {
            gatewayWorkload = workload;
          },
        })
      : await internalAdmission(c, WEB_ROUTES.dispatch, inspection ?? undefined);
  if (refusal !== null) return refusal;

  const read = await readJsonBody(c.req.raw);
  if (read === 'too_large') return c.json({ error: 'Body too large' }, 413);
  if (read === null) {
    return c.json({ error: 'Invalid body' }, 400);
  }
  const { body } = read;

  const parsed = internalDispatchRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body' }, 400);
  }

  // The AI gateway's registered scope names one alert, not the dispatch route: its token
  // authorizes the organization low-balance push and nothing else.
  if (gatewayInspection !== null && parsed.data.kind !== 'low_balance') {
    console.warn(
      JSON.stringify({
        event: 'notifications_dispatch_kind_refused',
        route: LOW_BALANCE_DISPATCH_ROUTE.label,
        kind: parsed.data.kind,
      })
    );
    // The token verified for one alert; the route this body needs is the Web contract, so the
    // challenge names that scope.
    const scope = WEB_ROUTES.dispatch.scope;
    const resourceMetadata =
      c.env.STS_RESOURCE_ORIGIN === undefined
        ? undefined
        : `${c.env.STS_RESOURCE_ORIGIN}${internalReceiver.metadataPath}`;
    return c.json(
      { error: 'insufficient_scope', scope },
      {
        status: 403,
        headers: {
          'cache-control': 'no-store',
          'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}"${
            resourceMetadata === undefined ? '' : `, resource_metadata="${resourceMetadata}"`
          }`,
        },
      }
    );
  }
  if (gatewayWorkload !== undefined) {
    observeInternalAuth(
      'notifications',
      LOW_BALANCE_DISPATCH_ROUTE.label,
      'sts',
      gatewayWorkload,
      internalAuthAnalyticsSink(c.env.INTERNAL_AUTH_COUNTER)
    );
  }

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const result = await dispatchInternalPushCore(parsed.data, {
    getRecipientDOStub: (userId: string) => getNotificationChannelStub(c.env, userId),
    readPreferencesBatch: async userIds => readPreferencesRows(db, userIds),
  });
  const failedRecipients = result.perRecipient.filter(r => r.outcome === 'failed').length;
  if (failedRecipients > 0) {
    // Counts and the caller-supplied dispatch id only — never recipient ids.
    console.warn('Internal dispatch completed with failed recipients', {
      dispatchId: c.req.header('X-Dispatch-Id') ?? null,
      kind: parsed.data.kind,
      failedRecipients,
      totalRecipients: result.perRecipient.length,
    });
  }
  return c.json(result);
});

// Registering a replacement iOS activity token retires the previous live
// `ios_activity` row; the retired card is only sent its `end` by a delivery
// pass, and those are otherwise driven by agent-session transitions. The web
// router asks for one here so an orphan card the client cannot see after
// process death is dismissed at registration instead of staying stacked under
// the new card for as long as the current agent state does not change. Same
// internal-secret auth as the dispatch route; the DO owns the rate limit, so a
// refresh inside the delivery window is deferred rather than dropped.
app.post(NOTIFICATIONS_GLANCEABLE_REFRESH_PATH, async c => {
  const refusal = await internalAdmission(c, WEB_ROUTES.glanceableRefresh);
  if (refusal !== null) return refusal;

  const read = await readJsonBody(c.req.raw);
  if (read === 'too_large') return c.json({ error: 'Body too large' }, 413);
  const parsed = glanceableScopeRefreshRequestSchema.safeParse(read?.body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid body' }, 400);
  }

  const { userId, organizationId } = parsed.data;
  const stub = getNotificationChannelStub(c.env, userId);
  await stub.refreshGlanceableSnapshot({ userId, organizationId });
  return c.json({ ok: true });
});

/**
 * HTTP and RPC entrypoint for the notifications Worker.
 *
 * RPC callers authenticate implicitly via the binding topology: only Workers
 * explicitly bound to `notifications` with `entrypoint: "NotificationsService"`
 * can reach these methods. No shared secret is needed.
 */
export class NotificationsService extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return app.fetch(request, this.env, this.ctx);
  }

  override async queue(batch: MessageBatch): Promise<void> {
    return queue(batch as Parameters<typeof queue>[0], this.env, this.ctx);
  }

  /**
   * Retention sweep for the notification history this worker writes. Any other
   * cron warns rather than running a sweep the trigger did not ask for.
   */
  async scheduled(controller: ScheduledController): Promise<void> {
    if (controller.cron !== NOTIFICATION_HISTORY_PRUNE_CRON) {
      console.warn('notifications_worker_unrecognized_cron', { cron: controller.cron });
      return;
    }
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    const { deleted, hasMore } = await pruneNotificationHistory(db);
    console.log('notification_history_prune_complete', { deleted, hasMore });
  }

  async clearBadgeBucketForUser(
    input: ClearBadgeBucketForUserInput
  ): Promise<ClearBadgeBucketForUserOutput> {
    const stub = getNotificationChannelStub(this.env, input.userId);
    const badgeCount = await stub.markBucketRead(input.badgeBucket, input.userId);
    return { badgeCount } satisfies ClearBadgeBucketForUserOutput;
  }

  async sendCloudAgentSessionNotification(
    params: SendCloudAgentSessionNotificationParams
  ): Promise<SendCloudAgentSessionNotificationResult> {
    return dispatchCloudAgentSessionPush(params, this.cloudAgentSessionPushDeps());
  }

  /** Refresh each affected scope without notification preferences or viewer-presence gates. */
  async refreshGlanceableSessions(params: RefreshGlanceableSessionsParams): Promise<void> {
    const { userId, cliSessionIds, approvalChangedSessionIds, cardFollowSessionIds } =
      refreshGlanceableSessionsInputSchema.parse(params);
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    // A caller that only refreshes the session card names the sessions whose
    // new content must reach a card. One indexed read decides whether any of
    // them is followed; when none is, the whole build and device wake is
    // pointless, so skip this call. The notifications refresh stays rate
    // limited per scope, which coalesces the callers that do pass the gate.
    // Both reads bind the user and session ids: a failure leaves this RPC with a
    // fixed label, never the database message with its params.
    if (cardFollowSessionIds !== undefined && cardFollowSessionIds.length > 0) {
      const followed = await withDiagnosticStage('session_follow_lookup', () =>
        db
          .select({ sessionId: user_activity_tokens.session_id })
          .from(user_activity_tokens)
          .where(
            and(
              eq(user_activity_tokens.user_id, userId),
              inArray(user_activity_tokens.session_id, cardFollowSessionIds),
              isNull(user_activity_tokens.superseded_at),
              inArray(user_activity_tokens.kind, [
                'ios_session_activity',
                'android_session_ongoing',
              ])
            )
          )
          .limit(1)
      );
      if (followed.length === 0) return;
    }
    // Read ownership too: an absent row is personal, but a foreign row is not authorized.
    // In parallel, check for any glanceable destination row: a refresh with
    // none can neither deliver nor clean up a superseded row, so building a
    // snapshot (an STS mint plus the web route) and waking the DO is wasted.
    // The activity check is a user-wide superset of every destination query in
    // `glanceable-delivery-deps.ts`: all glanceable kinds, with no
    // superseded/retired/grant-expiry/org filter, because superseded
    // `ios_activity` rows still receive their `end`, expired session rows are
    // deleted by the pass, and revoked widget grants are retired by it. The
    // push check mirrors the Expo reads exactly: iOS rows always wake, Android
    // rows only with an app version. Both use the `user_id` indexes and share
    // the ownership stage's diagnostic label.
    const [rows, activityDestination, pushDestination] = await Promise.all([
      withDiagnosticStage('session_ownership_lookup', () =>
        db
          .select({
            sessionId: cli_sessions_v2.session_id,
            userId: cli_sessions_v2.kilo_user_id,
            organizationId: cli_sessions_v2.organization_id,
          })
          .from(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, cliSessionIds))
      ),
      withDiagnosticStage('session_ownership_lookup', () =>
        db
          .select({ id: user_activity_tokens.id })
          .from(user_activity_tokens)
          .where(
            and(
              eq(user_activity_tokens.user_id, userId),
              inArray(user_activity_tokens.kind, [
                'ios_activity',
                'ios_push_to_start',
                'ios_session_activity',
                'ios_widget',
                'android_ongoing',
                'android_session_ongoing',
              ])
            )
          )
          .limit(1)
      ),
      withDiagnosticStage('session_ownership_lookup', () =>
        db
          .select({ id: user_push_tokens.id })
          .from(user_push_tokens)
          .where(
            and(
              eq(user_push_tokens.user_id, userId),
              or(
                eq(user_push_tokens.platform, 'ios'),
                and(
                  eq(user_push_tokens.platform, 'android'),
                  isNotNull(user_push_tokens.app_version)
                )
              )
            )
          )
          .limit(1)
      ),
    ]);
    if (activityDestination.length === 0 && pushDestination.length === 0) return;
    const byId = new Map(rows.map(row => [row.sessionId, row]));
    const scopesOf = (sessionIds: readonly string[]): Set<string | null> => {
      const scopes = new Set<string | null>();
      for (const sessionId of sessionIds) {
        const row = byId.get(sessionId);
        if (!row) scopes.add(null);
        else if (row.userId === userId) scopes.add(row.organizationId);
      }
      return scopes;
    };
    const scopes = scopesOf(cliSessionIds);
    // The window exemption reaches only the scope(s) that actually moved into or
    // out of `permission`. Forwarding the caller's flag to every scope would skip
    // the rate-limit/deferral branch for scopes with no approval change — an extra
    // build and device wake, the cost this window exists to prevent.
    const approvalScopes = scopesOf(approvalChangedSessionIds ?? []);

    // Every entrypoint uses the same user DO. The snapshot route still rechecks membership.
    const stub = getNotificationChannelStub(this.env, userId);
    const results = await Promise.allSettled(
      [...scopes].map(organizationId =>
        stub.refreshGlanceableSnapshot({
          userId,
          organizationId,
          approvalChanged: approvalScopes.has(organizationId),
        })
      )
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        console.warn('Glanceable aggregate delivery failed', {
          error: diagnosticMessageAcrossRpc('glanceable_refresh', result.reason),
        });
      }
    }
  }

  /**
   * Agent-callable push for the `notify_user` tool. Resolves the session
   * service-side, fails closed on a preference read failure, dispatches with
   * the CLI session presence context and the per-session agent rate limit,
   * and emits the deterministic `agent_push_outcome` structured log
   * (identifiers + outcome only, never message content).
   *
   * A thrown DO/transport error propagates as a thrown RPC error so the
   * caller's dispatch marker stays `pending`; returned results are
   * terminal.
   */
  async sendAgentSessionNotification(
    params: SendAgentSessionNotificationParams
  ): Promise<SendAgentSessionNotificationResult> {
    const result = await dispatchAgentSessionNotificationPush(
      params,
      this.agentSessionNotificationPushDeps()
    );
    // Deterministic outcome observer (§4.15). Identifiers and outcome only;
    // never the user-supplied message content.
    console.log({
      event: 'agent_push_outcome',
      cliSessionId: params.cliSessionId,
      notificationId: params.notificationId,
      outcome: result.dispatched ? 'delivered' : (result.reason ?? 'unknown'),
    });
    return result;
  }

  private agentSessionNotificationPushDeps(): DispatchAgentSessionNotificationPushDeps {
    let db: ReturnType<typeof getWorkerDb> | undefined;
    const getDbForCall = () => (db ??= getWorkerDb(this.env.HYPERDRIVE.connectionString));

    return {
      // Each read binds the user, session or organization id: a failure leaves
      // the RPC with a fixed label, never the database message with its params.
      getSession: async (userId, cliSessionId) => {
        const db = getDbForCall();
        const [session] = await withDiagnosticStage('session_lookup', () =>
          db
            .select({
              title: cli_sessions_v2.title,
              organizationId: cli_sessions_v2.organization_id,
              status: cli_sessions_v2.status,
              statusUpdatedAt: cli_sessions_v2.status_updated_at,
            })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.session_id, cliSessionId),
                eq(cli_sessions_v2.kilo_user_id, userId)
              )
            )
            .limit(1)
        );
        return session ?? null;
      },
      hasOrganizationAccess: async (userId, organizationId) => {
        const db = getDbForCall();
        const [membership] = await withDiagnosticStage('organization_access_lookup', () =>
          db
            .select({ id: organization_memberships.id })
            .from(organization_memberships)
            .where(
              and(
                eq(organization_memberships.organization_id, organizationId),
                eq(organization_memberships.kilo_user_id, userId)
              )
            )
            .limit(1)
        );
        return membership !== undefined;
      },
      readPreferences: async userId => readPreferencesRow(getDbForCall(), userId),
      dispatchPush: input => getNotificationChannelStub(this.env, input.userId).dispatchPush(input),
    };
  }

  async sendSessionReadyNotification(
    params: SendSessionReadyNotificationParams
  ): Promise<SendSessionReadyNotificationResult> {
    return dispatchSessionReadyPush(params, this.cloudAgentSessionPushDeps());
  }

  private cloudAgentSessionPushDeps(): DispatchCloudAgentSessionPushDeps {
    let db: ReturnType<typeof getWorkerDb> | undefined;
    const getDbForCall = () => (db ??= getWorkerDb(this.env.HYPERDRIVE.connectionString));
    // `getWorkerDb` fixes `pg.Pool` at `max: 1`, so a shared pool would
    // serialize the preference read behind the session lookup even when both
    // are started together. A separate pool lets the two queries overlap.
    let preferencesDb: ReturnType<typeof getWorkerDb> | undefined;
    const getPreferencesDb = () =>
      (preferencesDb ??= getWorkerDb(this.env.HYPERDRIVE.connectionString));

    return {
      // Each read binds the user, session or organization id: a failure leaves
      // the RPC with a fixed label, never the database message with its params.
      getSession: async (userId, cliSessionId) => {
        const db = getDbForCall();
        const [session] = await withDiagnosticStage('session_lookup', () =>
          db
            .select({
              title: cli_sessions_v2.title,
              organizationId: cli_sessions_v2.organization_id,
              prUrl: cli_sessions_v2.pr_url,
              status: cli_sessions_v2.status,
              statusUpdatedAt: cli_sessions_v2.status_updated_at,
            })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.session_id, cliSessionId),
                eq(cli_sessions_v2.kilo_user_id, userId)
              )
            )
            .limit(1)
        );
        return session ?? null;
      },
      hasOrganizationAccess: async (userId, organizationId) => {
        const db = getDbForCall();
        const [membership] = await withDiagnosticStage('organization_access_lookup', () =>
          db
            .select({ id: organization_memberships.id })
            .from(organization_memberships)
            .where(
              and(
                eq(organization_memberships.organization_id, organizationId),
                eq(organization_memberships.kilo_user_id, userId)
              )
            )
            .limit(1)
        );
        return membership !== undefined;
      },
      readPreferences: async userId => readPreferencesRow(getPreferencesDb(), userId),
      dispatchPush: input => getNotificationChannelStub(this.env, input.userId).dispatchPush(input),
    };
  }
}

export default NotificationsService;

/**
 * Read the full per-category preference row. Returns `null` when the user
 * has no row yet (default-on for every category). A thrown DB error
 * propagates so each call site can choose fail-closed semantics
 * (`agent_push_enabled` swallows it to `failed`; cloud-agent-session
 * surfaces it as `dispatch_failed`).
 */
const USER_NOTIFICATION_PREFERENCE_SELECTION = {
  agentPushEnabled: user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS.agentUpdates],
  agentAttentionEnabled:
    user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS.agentAttention],
  sessionStatusEnabled:
    user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS.sessionStatus],
  balanceAlertsEnabled:
    user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS.balanceAlerts],
  spendAlertsEnabled: user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS.spendAlerts],
  securityFindingsEnabled:
    user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS.securityFindings],
} as const;

async function readPreferencesRow(
  db: ReturnType<typeof getWorkerDb>,
  userId: string
): Promise<UserNotificationPreferences | null> {
  const [row] = await db
    .select(USER_NOTIFICATION_PREFERENCE_SELECTION)
    .from(user_notification_preferences)
    .where(eq(user_notification_preferences.user_id, userId))
    .limit(1);
  if (!row) return null;
  return row;
}

/**
 * Read the full per-category preference rows for a set of users in one query.
 * Users with no row are absent from the Map (default-on for every category).
 * A thrown DB error propagates so dispatch can fail closed for the batch.
 */
async function readPreferencesRows(
  db: ReturnType<typeof getWorkerDb>,
  userIds: string[]
): Promise<Map<string, UserNotificationPreferences>> {
  const preferences = new Map<string, UserNotificationPreferences>();
  if (userIds.length === 0) return preferences;
  const rows = await db
    .select({
      userId: user_notification_preferences.user_id,
      ...USER_NOTIFICATION_PREFERENCE_SELECTION,
    })
    .from(user_notification_preferences)
    .where(inArray(user_notification_preferences.user_id, userIds));
  for (const { userId, ...prefs } of rows) {
    preferences.set(userId, prefs);
  }
  return preferences;
}
