import {
  closeDeviceSessionsBatch,
  DEVICE_CLOSE_PATH,
  deviceCloseSessionIngestBody,
} from '@kilocode/worker-utils/device-session-close';
import { STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE } from '@kilocode/sts-contracts';
import { createInternalServiceReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { timingSafeEqual } from '@kilocode/encryption';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { createMiddleware } from 'hono/factory';
import {
  createPublicShareTextProjector,
  sessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import type { Env } from './env';
import { readSessionIngestSecret } from './secrets';
import {
  SESSION_INGEST_LEGACY_HEADER,
  SESSION_INGEST_LOCAL_ORIGIN,
  SESSION_INGEST_RECEIVER,
  SESSION_INGEST_RESOURCE_ORIGINS,
  sessionIngestRoute,
} from './internal-service-config';
import { requestContext } from './request-context';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';

import {
  invalidateLegacyOrgAccessCache,
  kiloJwtAuthMiddleware,
  rejectUnscopedUtsBearer,
  rejectUtsBearerOnInvalidation,
  selectUtsDiffRoute,
  selectUtsActiveSessionsRoute,
  selectRuntimeIngestRoute,
  selectUtsCliRoute,
  selectUtsUserRoute,
  userBearerMetadata,
  type KiloJwtAuthVariables,
} from './middleware/kilo-jwt-auth';
import { accountErasureApi, api } from './routes/api';
import {
  ACTIVE_SESSIONS_PATH,
  CLI_WEBSOCKET_PATH,
  INSTANCES_ACTIVE_PATH,
  RELAY_TICKET_MINT_PATHS,
  SCOPED_ACTIVE_SESSIONS_PATH,
  SCOPED_INTERRUPT_PATH,
  SCOPED_INTERRUPT_TICKET_PATH,
  SESSION_RENAME_NOTIFY_FULL_ROUTE,
} from './routes/paths';
import { cloudAgentSessionScopeApi } from './routes/cloud-agent-session-scope';
import { securityAnalysisResultApi } from './routes/security-analysis-result';
import { userDataExportApi } from './routes/user-data-export';
import { readHostedShareTranscript } from './services/hosted-share';
import { describeDbFailure, isDbFailureReported } from './util/db-failure';
import {
  resolveSessionShareToken,
  ShareLookupUnavailableError,
} from './services/session-share-token';
import { tenantRosterApi } from './routes/tenant-roster';
import { tenantInterruptApi } from './routes/tenant-interrupt';
import { getSessionIngestDO } from './dos/SessionIngestDO';
import { getSessionAccessCacheDO } from './dos/SessionAccessCacheDO';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import { getWorkerDb } from '@kilocode/db/client';
import { clearLiveRosterOrganizationClaims } from './services/live-roster';
import { invalidateKiloUserPepperCache } from './services/kilo-user-pepper';
import { getSessionExport } from './services/session-export';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { serviceBindingProps } from '@kilocode/worker-utils/service-binding-caller';
import {
  RESOURCE_METADATA_PATH,
  createInvalidateAuth,
  protectedResourceMetadata,
} from './session-access-invalidate-auth';
import { cloudAgentBindingCaller } from './cloud-agent-caller-auth';
import {
  SERVICE_AUTHORIZATION_HEADER,
  cloudAgentRpcReceiver,
  cloudAgentRpcRoute,
  serviceAuthorizationToken,
} from './cloud-agent-rpc-auth';
import {
  requireWebRouteCredential,
  webRouteCredentialMetadata,
  webRouteCredentialMetadataPath,
} from './web-route-auth';

const invalidateSessionAccessSchema = z.object({
  kiloUserId: z.string().min(1),
  organizationId: z.uuid(),
  allSessions: z.literal(true).optional(),
});

async function hasValidInternalSecret(
  c: {
    req: { header(name: string): string | undefined };
    env: Env;
  },
  ctx?: SecretsExecutionContext
): Promise<boolean> {
  const provided = c.req.header(SESSION_INGEST_LEGACY_HEADER);
  const expected = await readSessionIngestSecret(c.env, 'INTERNAL_API_SECRET', ctx);
  if (!provided || !expected || !timingSafeEqual(provided, expected)) return false;
  observeInternalAuth(
    'session-ingest',
    'cloud_agent_internal',
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
  );
  return true;
}

type AppEnv = {
  Bindings: Env;
  Variables: KiloJwtAuthVariables;
};

const requireValidInternalSecret = createMiddleware<AppEnv>(async (c, next) => {
  let isValid: boolean;
  try {
    isValid = await hasValidInternalSecret(c, requestContext(c));
  } catch (error) {
    console.error('Auth infrastructure failure', {
      operation: 'internal-api-secret-get',
      errorClass: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
  }
  if (!isValid) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  return next();
});

const requireCloudAgentCaller = createMiddleware<AppEnv>(async (c, next) => {
  if (cloudAgentBindingCaller.safeParse(serviceBindingProps(c)).success) return next();
  if (c.env.WORKER_ENV === 'production') {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  return requireValidInternalSecret(c, next);
});

/**
 * The cloud-agent-next service token on an internal HTTP route (SI-STS-01): the same
 * `session-ingest:rpc.cloud-agent` admission as the RPC entrypoint, in `enforce` mode: a
 * tokenless or bad-token caller is refused.
 */
function requireCloudAgentServiceToken(label: string) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const caller = cloudAgentBindingCaller.safeParse(serviceBindingProps(c));
    const ctx = requestContext(c);
    const admission = await cloudAgentRpcReceiver.admit(
      serviceAuthorizationToken(c.req.header(SERVICE_AUTHORIZATION_HEADER)),
      c.env,
      { ...cloudAgentRpcRoute, label },
      {
        waitUntil: p => ctx?.waitUntil(p),
        expectedCaller: caller.success ? caller.data.caller : undefined,
      }
    );
    if (admission.status === 'admitted') return next();
    if (admission.status === 'unavailable') {
      return c.json({ success: false, error: 'Service temporarily unavailable' }, 503);
    }
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  });
}

/**
 * The invalidation route's guard: web's STS token
 * (`session-access-invalidate-auth.ts`). The other internal routes keep the shared secret.
 */
const requireSessionAccessInvalidate = createInvalidateAuth<AppEnv>();

export const app = new Hono<AppEnv>();

/**
 * The one place that decides what an uncaught request failure reports. Hono's
 * default handler prints the error itself, and a Drizzle failure prints the SQL
 * and its bound parameters, which quote session and user identifiers. Log the
 * redacted failure class and SQLSTATE instead. `routePath` is the route pattern,
 * so no identifier from the request reaches the line. A failure that an
 * operation already labeled is not repeated.
 */
export function logUnhandledRequestFailure(
  error: unknown,
  request: { method: string; routePath: string }
): void {
  if (isDbFailureReported(error)) return;
  console.error({
    event: 'unhandled_request_error',
    method: request.method,
    route: request.routePath || 'unknown',
    ...describeDbFailure(error),
  });
}

app.onError((error, c) => {
  // An HTTPException is a deliberate answer (a body limit, an auth challenge), not a failure.
  if (error instanceof HTTPException) return error.getResponse();
  logUnhandledRequestFailure(error, { method: c.req.method, routePath: c.req.routePath });
  return c.text('Internal Server Error', 500);
});

const resourceMetadataSchema = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()),
  bearer_methods_supported: z.array(z.literal('header')),
  scopes_supported: z.array(z.string()),
});

app.get(RESOURCE_METADATA_PATH, async (c, next) => {
  const sts = protectedResourceMetadata(c.env);
  const uts = await userBearerMetadata(c.env);
  if (!sts || !uts) return sts ?? uts ?? (await next());

  const legacy = resourceMetadataSchema.parse(await sts.clone().json());
  const user = resourceMetadataSchema.parse(await uts.clone().json());
  if (legacy.resource !== user.resource) {
    return new URL(c.req.url).origin === user.resource ? uts : sts;
  }
  return c.json(
    {
      ...legacy,
      authorization_servers: [...legacy.authorization_servers, ...user.authorization_servers],
      scopes_supported: [...legacy.scopes_supported, ...user.scopes_supported],
    },
    200,
    { 'cache-control': 'public, max-age=300' }
  );
});

app.get(webRouteCredentialMetadataPath, async (c, next) => {
  return webRouteCredentialMetadata(c.env) ?? (await next());
});

app.route('/', tenantRosterApi);

// Opt in by method and path. Unlisted endpoints keep accepting only their existing credentials.
app.on('POST', '/api/session', selectUtsUserRoute('write'));
app.on('POST', '/api/session/:sessionId/ingest', selectUtsUserRoute('ingest'));
app.on('GET', CLI_WEBSOCKET_PATH, selectUtsCliRoute());
app.on(
  'GET',
  ['/api/session/:sessionId/export', '/api/session/:sessionId/messages'],
  selectUtsUserRoute('read')
);
app.on('GET', '/api/session/:sessionId/diff', selectUtsUserRoute('read'), selectUtsDiffRoute());
app.on(
  'POST',
  ['/api/session/:sessionId/share', '/api/session/:sessionId/unshare'],
  selectUtsUserRoute('share')
);
app.on('DELETE', '/api/session/:sessionId', selectUtsUserRoute('delete'));
app.on('POST', '/api/session/:sessionId/title', selectUtsUserRoute('title'));
// The account-wide relay ticket mints (full and subscription-only): a UTS `live.connect` grant,
// personal by construction.
app.on('POST', RELAY_TICKET_MINT_PATHS, selectUtsUserRoute('connect'));
app.on('GET', ACTIVE_SESSIONS_PATH, requireWebRouteCredential('active', 'GET'));
// The tenant-scoped roster is a UTS user read and has no service-credential or
// account-wide fallback: it never reaches the legacy `/api/sessions/active` arm.
app.on('GET', SCOPED_ACTIVE_SESSIONS_PATH, selectUtsActiveSessionsRoute());
app.on(
  'POST',
  [SCOPED_INTERRUPT_TICKET_PATH, SCOPED_INTERRUPT_PATH],
  selectUtsUserRoute('live-command')
);
app.on('GET', INSTANCES_ACTIVE_PATH, selectUtsUserRoute('instances'));
app.on(
  'POST',
  SESSION_RENAME_NOTIFY_FULL_ROUTE,
  selectUtsUserRoute('renameNotify'),
  requireWebRouteCredential('rename', 'POST')
);
// After the user routes above, so a runtime Session Ingest token replaces their choice on its four
// routes (src/runtime-ingest.ts).
app.on(
  'POST',
  ['/api/session', '/api/session/:sessionId/ingest', '/api/session/:sessionId/title'],
  selectRuntimeIngestRoute('POST')
);
app.on('GET', '/api/session/:sessionId/export', selectRuntimeIngestRoute('GET'));
app.on('POST', '/api/workspaces/notify', requireWebRouteCredential('workspaceUpdates', 'POST'));
app.use('/api/*', rejectUnscopedUtsBearer, kiloJwtAuthMiddleware);
app.route('/api', tenantInterruptApi);
app.route('/api', api);
app.route('/', accountErasureApi);

// Scoped session routes are internet-reachable. The caller credential authenticates the
// proxy; the JWT identifies the owning user.
app.use('/internal/cloud-agent/v1/*', rejectUnscopedUtsBearer);
app.use(
  '/internal/cloud-agent/v1/*',
  createMiddleware<AppEnv>((c, next) =>
    c.env.WORKER_ENV === 'production' ? requireCloudAgentCaller(c, next) : next()
  ),
  kiloJwtAuthMiddleware,
  createMiddleware<AppEnv>((c, next) =>
    c.env.WORKER_ENV === 'production' ? next() : requireCloudAgentCaller(c, next)
  )
);
app.route('/internal/cloud-agent/v1', cloudAgentSessionScopeApi);
app.route('/', securityAnalysisResultApi);
app.route('/', userDataExportApi);

/**
 * Resolve a public share token for a request. A database failure is answered as an unavailable
 * lookup with one fixed structured event; the caught error, its message and every identifier stay
 * out of the log. A canceled request keeps its own abort.
 */
async function resolveSharedSessionForRequest(
  c: Context<AppEnv>,
  shareToken: string
): Promise<Awaited<ReturnType<typeof resolveSessionShareToken>> | Response> {
  try {
    return await resolveSessionShareToken(c.env, shareToken, undefined, requestContext(c));
  } catch (error) {
    if (c.req.raw.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    if (!(error instanceof ShareLookupUnavailableError)) throw error;
    console.warn(JSON.stringify({ event: 'share_lookup_unavailable', reason: 'database_error' }));
    return c.json({ success: false, error: 'share_lookup_unavailable' }, 503, {
      'cache-control': 'no-store',
    });
  }
}

const projectPublicMetadataText = createPublicShareTextProjector([]);

function sharedSessionMetadataPayload(
  sharedSession: NonNullable<Awaited<ReturnType<typeof resolveSessionShareToken>>>
) {
  return {
    success: true as const,
    title: sharedSession.title === null ? null : projectPublicMetadataText(sharedSession.title),
    owner_name: sharedSession.ownerName,
    git_url: sharedSession.gitUrl,
    git_branch: sharedSession.gitBranch,
    created_at: new Date(sharedSession.createdAt).toISOString(),
  };
}

/**
 * Prefix a JSON snapshot stream with shared session metadata without buffering it.
 * The resulting body is `{"metadata":<metadata>,"snapshot":<streamed snapshot>}`.
 */
function withMetadataStream(
  stream: ReadableStream<Uint8Array>,
  metadata: ReturnType<typeof sharedSessionMetadataPayload>
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const prefix = encoder.encode(`{"metadata":${JSON.stringify(metadata)},"snapshot":`);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let prefixed = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!prefixed) {
        prefixed = true;
        controller.enqueue(prefix);
        return;
      }
      reader ??= stream.getReader();
      const { done, value } = await reader.read();
      if (done) {
        controller.enqueue(encoder.encode('}'));
        controller.close();
        return;
      }
      if (value !== undefined) {
        controller.enqueue(value);
      }
    },
    async cancel(reason) {
      await (reader ?? stream).cancel(reason);
    },
  });
}

// Public session endpoint: resolve the purpose-bound share token, then return
// the public transcript for the current session generation.
app.get('/session/:shareToken', async c => {
  const sharedSession = await resolveSharedSessionForRequest(c, c.req.param('shareToken'));
  if (sharedSession instanceof Response) return sharedSession;
  if (!sharedSession) {
    return c.json({ success: false, error: 'session_not_found' }, 404, {
      'cache-control': 'no-store',
    });
  }

  const includeMetadata = c.req.query('include_metadata') === '1';
  const metadata = includeMetadata ? sharedSessionMetadataPayload(sharedSession) : undefined;

  // A native hosted publication lives in Session Sync and only there, so an unavailable read fails
  // closed. A pre-cutover link has no native marker: its live stream or frozen snapshot stays in
  // the ingest object, which is the path below.
  const readsSessionSync = sharedSession.hosted && sharedSession.nativePublication;
  if (readsSessionSync) {
    const transcript = await readHostedShareTranscript(
      c.env,
      {
        sessionId: sharedSession.sessionId,
        userId: sharedSession.kiloUserId,
        organizationId: sharedSession.organizationId,
        includeNewMessages: sharedSession.includeNewMessages,
        syncRevision: sharedSession.syncRevision,
        title: sharedSession.title,
        createdAt: sharedSession.createdAt,
        sharedAtMs: sharedSession.sharedAtMs,
      },
      requestContext(c),
      c.req.raw.signal
    );
    if (transcript.kind === 'snapshot') {
      const body = metadata
        ? `{"metadata":${JSON.stringify(metadata)},"snapshot":${transcript.body}}`
        : transcript.body;
      return c.body(body, 200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
    }
    return c.json(
      {
        success: false,
        error: 'transcript_unavailable',
        reason: transcript.reason,
        ...(metadata ? { metadata } : {}),
      },
      503,
      { 'cache-control': 'no-store' }
    );
  }

  const session = getSessionIngestDO(c.env, {
    kiloUserId: sharedSession.kiloUserId,
    sessionId: sharedSession.sessionId,
  });
  let stream: ReadableStream<Uint8Array>;
  try {
    stream =
      sharedSession.contentCutoffMs === null
        ? await session.getLiveSharedSessionStream()
        : await session.getSharedSessionStream({
            publicId: sharedSession.publicId,
            ingestedBeforeMs: sharedSession.contentCutoffMs,
          });
  } catch (error) {
    if (c.req.raw.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    if (!metadata) throw error;
    return c.json(
      {
        success: false,
        error: 'transcript_unavailable',
        reason: 'read_failed',
        metadata,
      },
      503,
      { 'cache-control': 'no-store' }
    );
  }

  const body = metadata ? withMetadataStream(stream, metadata) : stream;
  return c.body(body, 200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
});

app.get('/session/:shareToken/metadata', async c => {
  const sharedSession = await resolveSharedSessionForRequest(c, c.req.param('shareToken'));
  if (sharedSession instanceof Response) return sharedSession;
  if (!sharedSession) {
    return c.json({ success: false, error: 'session_not_found' }, 404, {
      'cache-control': 'no-store',
    });
  }

  return c.json(sharedSessionMetadataPayload(sharedSession), 200, {
    'cache-control': 'no-store',
  });
});

const deviceSessionCloseRoute = sessionIngestRoute({
  label: 'device_session_close',
  scope: STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE.scope,
  workloads: ['web'],
});
const deviceSessionCloseReceiver = createInternalServiceReceiver({
  receiver: SESSION_INGEST_RECEIVER,
  audience: STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE.audience,
  resourcePath: '/internal',
  routes: [deviceSessionCloseRoute],
  resourceOrigins: SESSION_INGEST_RESOURCE_ORIGINS,
  localOrigin: SESSION_INGEST_LOCAL_ORIGIN,
});
const deviceSessionCloseSchema = deviceCloseSessionIngestBody;

app.get(
  deviceSessionCloseReceiver.metadataPath,
  c => deviceSessionCloseReceiver.stsProtectedResourceMetadata(c.env) ?? c.notFound()
);

app.post(DEVICE_CLOSE_PATH, bodyLimit({ maxSize: 32 * 1024 }), async c => {
  const ctx = requestContext(c);
  const refusal = await deviceSessionCloseReceiver.admitSts(
    c.req.raw,
    c.env,
    deviceSessionCloseRoute,
    { waitUntil: promise => ctx?.waitUntil(promise) }
  );
  if (refusal) return refusal;

  const parsed = deviceSessionCloseSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    console.warn(
      JSON.stringify({ event: 'device_session_close_invalid_request', receiver: 'session-ingest' })
    );
    return c.json({ error: 'Invalid request' }, 400);
  }

  if (parsed.data.userIds) {
    // Block and pepper-rotation notifications arrive here as account-only batches. Drop the
    // named rows on this isolate immediately; other isolates revalidate within the short TTL.
    for (const kiloUserId of parsed.data.userIds) invalidateKiloUserPepperCache(kiloUserId);
    return c.json(
      await closeDeviceSessionsBatch('session-ingest', parsed.data.userIds, async kiloUserId =>
        getUserConnectionDO(c.env, { kiloUserId }).closeAllSockets()
      )
    );
  }
  const { kiloUserId, deviceSessionId } = parsed.data;
  invalidateKiloUserPepperCache(kiloUserId);
  try {
    const stub = getUserConnectionDO(c.env, { kiloUserId });
    if (deviceSessionId) await stub.closeDeviceSockets(deviceSessionId);
    else await stub.closeAllSockets();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'device_session_close_failed',
        receiver: 'session-ingest',
        mode: deviceSessionId ? 'device' : 'all',
        errorClass: error instanceof Error ? error.name : typeof error,
      })
    );
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  return c.body(null, 204);
});

app.post(
  '/internal/session-access/invalidate',
  rejectUtsBearerOnInvalidation,
  requireSessionAccessInvalidate,
  bodyLimit({ maxSize: 2048 }),
  async c => {
    const parsed = invalidateSessionAccessSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid request', issues: parsed.error.issues }, 400);
    }

    invalidateKiloUserPepperCache(parsed.data.kiloUserId);
    invalidateLegacyOrgAccessCache(
      parsed.data.kiloUserId,
      parsed.data.allSessions ? undefined : parsed.data.organizationId
    );
    const cache = getSessionAccessCacheDO(c.env, { kiloUserId: parsed.data.kiloUserId });
    if (parsed.data.allSessions) {
      await cache.invalidateAll();
    } else {
      await cache.invalidateOrganization(parsed.data.organizationId);
    }

    await getUserConnectionDO(c.env, { kiloUserId: parsed.data.kiloUserId }).closeViewerSockets();

    const cleanup = Promise.resolve()
      .then(() =>
        clearLiveRosterOrganizationClaims(
          getWorkerDb(c.env.HYPERDRIVE.connectionString),
          parsed.data
        )
      )
      .catch(() => console.error('Could not clear live roster claims on membership removal'));
    requestContext(c)?.waitUntil(cleanup);

    return c.body(null, 204);
  }
);

app.get(
  '/internal/session/:sessionId/export',
  rejectUnscopedUtsBearer,
  requireCloudAgentCaller,
  requireCloudAgentServiceToken('internalSessionExport'),
  async c => {
    const kiloUserId = c.req.header('X-Kilo-User-Id');
    if (!kiloUserId) return c.json({ success: false, error: 'Missing X-Kilo-User-Id' }, 400);

    const parsed = sessionIdSchema.safeParse(c.req.param('sessionId'));
    if (!parsed.success) return c.json({ success: false, error: 'Invalid sessionId' }, 400);

    const result = await getSessionExport(c.env, parsed.data, kiloUserId, {
      executionContext: requestContext(c),
    });
    if (result.status !== 'ok') return c.json({ success: false, error: 'Session not found' }, 404);

    return c.body(result.stream, 200, { 'content-type': 'application/json; charset=utf-8' });
  }
);
