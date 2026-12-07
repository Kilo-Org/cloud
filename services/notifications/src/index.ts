import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { timingSafeEqual } from '@kilocode/encryption';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { getWorkerDb } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  organization_memberships,
  user_activity_tokens,
  user_notification_preferences,
} from '@kilocode/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  internalAuthAnalyticsSink,
  observeInternalAuth,
  type InternalAuthAnalyticsBinding,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  internalCredentialAcceptance,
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
  refreshGlanceableSessionsInputSchema,
  sendAgentSessionNotificationInputSchema,
  sendCloudAgentSessionNotificationInputSchema,
  sendSessionReadyNotificationInputSchema,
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

import { authMiddleware, notificationsUserGate, userBearerEnv, type AuthContext } from './auth';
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
import { skipProviderPush } from './lib/push-gate';
import { queue } from './queue-consumer';
import {
  logCredentialRefused,
  logSecretUnavailable,
  readNotificationsSecret,
  secretRefusal,
  secretsSourceLabel,
  type GuardRoute,
} from './secrets';

import type { NotificationChannelDO, NotificationChannelSqlDO } from './dos/NotificationChannelDO';

export { NotificationChannelDO, NotificationChannelSqlDO } from './dos/NotificationChannelDO';

/**
 * The channel namespace a request routes to. Stage 1 keeps every call on the KV
 * class (`NOTIFICATION_CHANNEL_BACKEND` unset or `legacy`): a gradual rollout
 * leaves old isolates serving that name, and they do not implement the SQLite
 * class. Stage 2 flips the var to `sqlite`; both classes are bound in both
 * stages, so the flip is one variable change.
 */
type ChannelRouteEnv = {
  NOTIFICATION_CHANNEL_BACKEND?: string;
  NOTIFICATION_CHANNEL_DO: DurableObjectNamespace<NotificationChannelDO>;
  NOTIFICATION_CHANNEL_SQL_DO?: DurableObjectNamespace<NotificationChannelSqlDO>;
};

function getNotificationChannelStub(
  env: ChannelRouteEnv,
  userId: string
): DurableObjectStub<NotificationChannelDO> {
  const namespace: DurableObjectNamespace<NotificationChannelDO> =
    env.NOTIFICATION_CHANNEL_BACKEND === 'sqlite' && env.NOTIFICATION_CHANNEL_SQL_DO !== undefined
      ? env.NOTIFICATION_CHANNEL_SQL_DO
      : env.NOTIFICATION_CHANNEL_DO;
  return namespace.get(namespace.idFromName(userId));
}

const ALLOWED_ORIGINS = ['https://kilo.ai', 'https://app.kilo.ai', 'http://localhost:3000'];

// The production overlay supplies these optional settings. Session Ingest tests
// also compile this Worker with their own ambient Env, without the overlay.
type NotificationsReceiverEnv = Env &
  InternalReceiverEnv & {
    LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT?: string;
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

app.get('/v1/badges', async c => {
  const userId = c.get('callerId');
  const stub = getNotificationChannelStub(c.env, userId);
  const buckets = await stub.listNonZeroBuckets(userId);
  const response = { buckets } satisfies ListBadgesResponse;
  return c.json(response);
});

app.post('/v1/badges/mark-read', async c => {
  const userId = c.get('callerId');
  const body: unknown = await c.req.json().catch(() => null);
  const parsedBody = markBadgeReadInputSchema.safeParse(body);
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
  // A deployment that binds no internal secret (the closed staging environment)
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
 * different registered scope and caller. It is an STS-only contract, enabled only by the exact
 * value `LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT=sts-only`, and it admits `kind: 'low_balance'`
 * only: the Gateway holds no shared secret for this route.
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
  // A deployed production Worker requires STS without a selector: every value but `disabled`
  // reads `sts-only`, so a stale switch can never re-admit the shared secret.
  production: (env: InternalReceiverEnv) => env.STS_ENVIRONMENT === 'production',
} as const;
const internalReceiver = createInternalServiceReceiver({
  ...receiverConfig,
  routes: WEB_INTERNAL_ROUTES,
});

// Only the exact Gateway setting enables its contract, and the contract itself is STS-only: no
// selector can admit the shared secret on this route. The Web mode still governs requests
// without that scope hint, including legacy dispatch and all glanceable refreshes.
function gatewayReceiverEnv(env: NotificationsReceiverEnv): InternalReceiverEnv | null {
  if (env.LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT !== 'sts-only') return null;
  return {
    WORKER_ENV: env.WORKER_ENV,
    STS_ENVIRONMENT: env.STS_ENVIRONMENT,
    STS_ISSUER: env.STS_ISSUER,
    STS_RESOURCE_ORIGIN: env.STS_RESOURCE_ORIGIN,
  };
}

/**
 * True when the Web routes admit STS. The receiver's production predicate pins a deployed Worker
 * to `sts-only` whatever the switch says; staging keeps the shared-secret profile behind it.
 */
function webStsAdmitted(env: NotificationsReceiverEnv): boolean {
  return (
    internalCredentialAcceptance(env.INTERNAL_CREDENTIAL_ACCEPT, {
      production: env.STS_ENVIRONMENT === 'production',
    })?.sts === true
  );
}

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
  return internalReceiver.admit(
    c.req.raw,
    c.env,
    route,
    async () => {
      if (!(await hasValidInternalSecret(c, route.label))) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    {
      waitUntil: promise => c.executionCtx.waitUntil(promise),
      sink: onStsVerified ? undefined : internalAuthAnalyticsSink(c.env.INTERNAL_AUTH_COUNTER),
      bearerInspection,
      onStsVerified,
    }
  );
}

app.get(internalReceiver.metadataPath, c => {
  const gatewayEnv = gatewayReceiverEnv(c.env);
  if (gatewayEnv === null) {
    return internalReceiver.protectedResourceMetadata(c.env) ?? c.notFound();
  }
  const scopes = new Set<string>();
  if (webStsAdmitted(c.env)) {
    for (const route of WEB_INTERNAL_ROUTES) scopes.add(route.scope);
  }
  scopes.add(LOW_BALANCE_DISPATCH_ROUTE.scope);
  return (
    internalReceiver.stsProtectedResourceMetadata(gatewayEnv, { scopes: [...scopes] }) ??
    c.notFound()
  );
});

// Internal service-to-service dispatch (low-balance + spend-alert +
// security-finding). Intentionally outside `/v1/*` so user-JWT auth
// middleware does not apply.
app.post('/internal/v1/dispatch', async c => {
  const gatewayEnv = gatewayReceiverEnv(c.env);
  const inspection =
    gatewayEnv === null ? null : inspectBearerScope(c.req.header('authorization') ?? null);
  // The scope hint only selects the verifier; admitSts still checks the exact scope and the
  // exact `ai-gateway` workload.
  const gatewayInspection =
    gatewayEnv !== null && inspection?.scopeHint === LOW_BALANCE_DISPATCH_ROUTE.scope
      ? inspection
      : null;
  let gatewayWorkload: string | undefined;
  // The Gateway contract is admitSts only: the legacy shared secret is never read on this path.
  const refusal =
    gatewayEnv !== null && gatewayInspection !== null
      ? await internalReceiver.admitSts(c.req.raw, gatewayEnv, LOW_BALANCE_DISPATCH_ROUTE, {
          waitUntil: promise => c.executionCtx.waitUntil(promise),
          bearerInspection: gatewayInspection,
          onStsVerified: workload => {
            gatewayWorkload = workload;
          },
        })
      : await internalAdmission(c, WEB_ROUTES.dispatch, inspection ?? undefined);
  if (refusal !== null) return refusal;

  const body: unknown = await c.req.json().catch(() => null);
  if (body === null) {
    return c.json({ error: 'Invalid body' }, 400);
  }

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
    // challenge names that scope. A Web edge that admits no STS token gets no scope hint.
    const scope = webStsAdmitted(c.env) ? WEB_ROUTES.dispatch.scope : undefined;
    const resourceMetadata =
      gatewayEnv?.STS_RESOURCE_ORIGIN === undefined
        ? undefined
        : `${gatewayEnv.STS_RESOURCE_ORIGIN}${internalReceiver.metadataPath}`;
    return c.json(
      scope === undefined
        ? { error: 'insufficient_scope' }
        : { error: 'insufficient_scope', scope },
      {
        status: 403,
        headers: {
          'cache-control': 'no-store',
          'www-authenticate': `Bearer error="insufficient_scope"${
            scope === undefined ? '' : `, scope="${scope}"`
          }${resourceMetadata === undefined ? '' : `, resource_metadata="${resourceMetadata}"`}`,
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

  // Staging push gate (`lib/push-gate.ts`): no database client and no
  // preference read. Each recipient still takes the shared dedupe and result
  // mapping through its user DO, whose own gate records the refusal and
  // answers `no_tokens`; a missing row means default preferences, which let
  // every kind reach it.
  const db = skipProviderPush(c.env, 'push_entrypoint')
    ? null
    : getWorkerDb(c.env.HYPERDRIVE.connectionString);
  const result = await dispatchInternalPushCore(parsed.data, {
    getRecipientDOStub: (userId: string) => getNotificationChannelStub(c.env, userId),
    readPreferences: async userId => (db === null ? null : readPreferencesRow(db, userId)),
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
app.post('/internal/v1/glanceable-refresh', async c => {
  const refusal = await internalAdmission(c, WEB_ROUTES.glanceableRefresh);
  if (refusal !== null) return refusal;

  const body: unknown = await c.req.json().catch(() => null);
  const parsed = glanceableScopeRefreshRequestSchema.safeParse(body);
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
    if (refusedByPushGate(this.env, sendCloudAgentSessionNotificationInputSchema, params)) {
      return { dispatched: false };
    }
    return dispatchCloudAgentSessionPush(params, this.cloudAgentSessionPushDeps());
  }

  /** Refresh each affected scope without notification preferences or viewer-presence gates. */
  async refreshGlanceableSessions(params: RefreshGlanceableSessionsParams): Promise<void> {
    const { userId, cliSessionIds, approvalChangedSessionIds, cardFollowSessionIds } =
      refreshGlanceableSessionsInputSchema.parse(params);
    // Staging push gate: no session or token read and no DO refresh.
    if (skipProviderPush(this.env, 'glanceable_refresh')) return;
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
    const rows = await withDiagnosticStage('session_ownership_lookup', () =>
      db
        .select({
          sessionId: cli_sessions_v2.session_id,
          userId: cli_sessions_v2.kilo_user_id,
          organizationId: cli_sessions_v2.organization_id,
        })
        .from(cli_sessions_v2)
        .where(inArray(cli_sessions_v2.session_id, cliSessionIds))
    );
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
    let result: SendAgentSessionNotificationResult;
    if (refusedByPushGate(this.env, sendAgentSessionNotificationInputSchema, params)) {
      result = { dispatched: false, reason: 'no_tokens' };
    } else {
      result = await dispatchAgentSessionNotificationPush(
        params,
        this.agentSessionNotificationPushDeps()
      );
    }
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
      dispatchPush: input =>
        getNotificationChannelStub(this.env, input.userId).dispatchPush(input),
    };
  }

  async sendSessionReadyNotification(
    params: SendSessionReadyNotificationParams
  ): Promise<SendSessionReadyNotificationResult> {
    if (refusedByPushGate(this.env, sendSessionReadyNotificationInputSchema, params)) {
      return { dispatched: false };
    }
    return dispatchSessionReadyPush(params, this.cloudAgentSessionPushDeps());
  }

  private cloudAgentSessionPushDeps(): DispatchCloudAgentSessionPushDeps {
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
      readPreferences: async userId => readPreferencesRow(getDbForCall(), userId),
      dispatchPush: input =>
        getNotificationChannelStub(this.env, input.userId).dispatchPush(input),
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
async function readPreferencesRow(
  db: ReturnType<typeof getWorkerDb>,
  userId: string
): Promise<UserNotificationPreferences | null> {
  const [row] = await db
    .select({
      agentPushEnabled: user_notification_preferences.agent_push_enabled,
      agentAttentionEnabled: user_notification_preferences.agent_attention_enabled,
      sessionStatusEnabled: user_notification_preferences.session_status_enabled,
      balanceAlertsEnabled: user_notification_preferences.balance_alerts_enabled,
      spendAlertsEnabled: user_notification_preferences.spend_alerts_enabled,
      securityFindingsEnabled: user_notification_preferences.security_findings_enabled,
    })
    .from(user_notification_preferences)
    .where(eq(user_notification_preferences.user_id, userId))
    .limit(1);
  if (!row) return null;
  return row;
}

/**
 * Staging push gate for a push-only RPC (`lib/push-gate.ts`), checked before
 * the RPC's first database read. Input is still validated, so a malformed call
 * throws whether or not the gate is closed. A refused RPC reports no delivery.
 */
function refusedByPushGate(
  env: Env,
  inputSchema: { parse(value: unknown): unknown },
  params: unknown
): boolean {
  if (!skipProviderPush(env, 'push_entrypoint')) return false;
  inputSchema.parse(params);
  return true;
}
