import {
  DISCORD_RUN_STREAM_TICKET_PREFIX,
  resourceOriginOf,
  UTS_PREVIEW_OPEN_PATH,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { registerAwsSetupRoutes } from './byoc/aws-setup-routes.js';
import { registerAwsStackProxyRoute } from './aws-stack-proxy/route.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { decodeJwt } from 'jose';
import { billingSubjectSchema, type BillingPolicyAdmission } from '@kilocode/container-usage';
import { captureCloudAgentException, instrumentCloudAgentWorker } from './sentry.js';
import type { Context, Next } from 'hono';
import { trpcServer } from '@hono/trpc-server';
import { appRouter } from './router.js';
import type { Env, TRPCContext } from './types.js';
import type { HonoContext } from './hono-context.js';
import { logger, withLogTags } from './logger.js';
import { validateStreamTicket, STREAM_TICKET_AUDIENCE } from './auth.js';
import { validateKiloToken } from './validate-kilo-token.js';
import { readCloudAgentNextSecret, readCloudAgentStreamTicketSecret } from './secrets.js';
import { sessionIngestAuthHeaders } from './session-ingest-auth.js';
import { requestContext } from './request-context.js';
import { createTrpcContext } from './trpc-context.js';
import { consumeStreamTicketNonce } from './persistence/StreamTicketNonceDO.js';
import { FEATURE_HEADER } from '@kilocode/app-shared/platforms';
import { parseTraceContext, runWithTraceContext } from './trace.js';
import { createNotFoundHandler, isTransientDurableObjectFailure } from '@kilocode/worker-utils';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { internalResourceMetadata, requireInternalApi } from './internal-route-auth.js';
import {
  INTERNAL_RESOURCE_METADATA_PATH,
  serviceTokenRefusalHeaders,
} from './internal-service-auth.js';
import { RESOURCE_METADATA_PATH } from '@kilocode/worker-uts-auth';
import { createWorkerErrorHandler } from './error-handler.js';
import { reportTrpcFailure } from './trpc-failure-report.js';
import { buildTrpcErrorResponse } from './trpc-error.js';
import { createCallbackQueueConsumer } from './callbacks/index.js';
import {
  CLOUD_AGENT_REPORT_QUEUE_NAMES,
  consumeCloudAgentReportBatch,
  removeExpiredCloudAgentReportData,
} from './telemetry/report-consumer.js';
import { runCloudAgentOutcomeCollection } from './telemetry/outcome-aggregate.js';
import { runCloudAgentOpenStockCollection } from './telemetry/open-stock.js';
import { reconcilePersonalSessionDeletes } from './router/handlers/hosted-workspace-mutations.js';
import { resumePendingWorktreeDeletions } from './router/handlers/worktree-deletion.js';
import { authMiddleware, sessionReaderResourceMetadata } from './middleware/auth.js';
import { bindStream, hostedCliAuth, STREAM_REVALIDATION_MS } from './middleware/hosted-cli-auth.js';
import { balanceMiddleware } from './middleware/balance.js';
import { projectSessionAccessHttpError, requireCurrentSessionAccess } from './session-access.js';
import { and, eq, isNotNull } from 'drizzle-orm';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { getPgDb } from './db/pg.js';
import {
  KILO_FACADE_AUTH_TOKEN_HEADER,
  KILO_FACADE_TENANT_HEADER,
  KILO_FACADE_USER_ID_HEADER,
} from './kilo-facade/user-kilo-facade.js';
import type { HostedTenant } from './hosted-tenant.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import { streamFilterQueryError } from './websocket/filters.js';
import { isControlSession } from './session-identity.js';
import { redeemUtsEntryTicket } from './uts-entry-ticket.js';
import {
  checkUtsSocketRevocation,
  setUtsSocketHeaders,
  type UtsSocketRecord,
} from './uts-socket-revocation.js';
import { isUtsTicket } from '@kilocode/worker-uts-auth/ticket';
import { handlePreviewOpen, handlePreviewRequest } from './preview/route.js';
import { matchPreviewHost } from './preview/host.js';
import { withoutPreviewMarkers } from './shared/preview-headers.js';
import { redeemDiscordRunStream } from './bot-work-grant.js';
import type { DiscordStreamTarget } from '@kilocode/uts-contracts';
import { parseBearerCredential } from './sandbox-control/credential.js';
import { SANDBOX_TERMINAL_PATH_PREFIX } from './shared/sandbox-terminal-protocol.js';
import {
  admitSandboxTerminalUpgrade,
  admitSandboxWrapperUpgrade,
} from './sandbox-control/socket-admission.js';
import { admitPreviewTunnelUpgrade } from './preview-tunnel/tunnel-admission.js';
import { PtyIdSchema, sessionIdSchema } from './router/schemas.js';
import { registerRuntimeArtifactRoutes } from './sandbox-control/runtime-artifact-routes.js';
import { registerStartupFailureRoute } from './sandbox-control/startup-failure.js';
import { registerControlLogRoutes } from './sandbox-control/log-routes.js';
import { registerWorkspaceArtifactRoutes } from './sandbox-control/workspace-artifact-routes.js';
import { registerEnvironmentBuildRoutes } from './environment-build/routes.js';
import {
  resolveRuntimeHandleIssuer,
  runtimeCredentialProxyFacadeBaseUrl,
  runtimeCredentialProxyUpstream,
  runtimeHandleVerificationMethod,
  type RuntimeProxyHandleClaims,
  verifyRuntimeCredentialProxyHandle,
  isUtsRuntimeHandle,
  RuntimeHandleVerificationUnavailable,
} from './runtime-credential-proxy.js';
import {
  parseRuntimeProxyOriginProof,
  RUNTIME_PROXY_ORIGIN_HEADER,
} from './runtime-credential-proxy-origin.js';
import {
  ISOLATED_REPOSITORY_INFERENCE_PREFIX,
  isolatedRepositoryGatewayUrl,
  isolatedRepositoryInferenceOperation,
} from './kilo/isolated-repository-gateway.js';
import { isolatedInferenceBody } from './sandbox-containers/isolated-repository-inference.js';
import {
  logRuntimeProxyRequestFailed,
  readUpstreamFailureEvidence,
  runtimeProxyRequestShape,
} from './runtime-credential-proxy-diagnostics.js';
import { deriveKiloSandboxTargets, deriveLoopbackFacadeTargets } from './kilo/kilo-targets.js';
import {
  classifyRuntimeCredentialProxyPath,
  runtimeProxyGatewayInferencePath,
  inferRuntimeCredentialProxyRoute,
  resolveRuntimeCredentialProxyScopeIngestRoute,
  resolveRuntimeCredentialProxyScopedIngestRoute,
  type RuntimeCredentialProxyRoute,
} from './kilo/runtime-credential-proxy-routes.js';
import { runtimeTokenFitsDestination } from './session/runtime-authorization-persistence.js';
import { readBoundedBody } from './utils/read-bounded-body.js';
import { consumeBoundedRequestBodyBytes } from './bounded-request-body.js';
import { validateGitCommitForSigning } from '@kilocode/encryption';
import type { SessionGitCommitSigningAuthorization } from './control-plane/session/session-do.js';
import {
  encodeCloudAgentSessionScopeV2ViewHeaders,
  forwardCloudAgentSessionScopeRequest,
  forwardCloudAgentSessionScopeV2Request,
} from './cloud-agent-session-scope-proxy.js';
import type { RuntimeProxyGrantResolution } from './runtime-credential-proxy-rpc.js';
import {
  issueRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { TRPCError } from '@trpc/server';
import {
  readWidgetApprovalKey,
  readWidgetApprovalKeys,
  widgetApprovalKeyRequestSchema,
  widgetApprovalKeysRequestSchema,
  type WidgetApproval,
} from './widget-approval-key.js';
import { z } from 'zod';
import {
  CODE_REVIEW_CONTAINERS_BILLING_SERVICE,
  containersBillingIdentity,
} from './container-usage-context.js';
import type {
  CodeReviewBillingStatus,
  ContainersBillingStatus,
} from '@kilocode/worker-utils/cloud-agent-compute';
import {
  CLOUDFLARE_CONTAINERS_INSTANCES,
  getSandboxAllocationProvider,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import { isReviewByocAllocationAvailable } from './sandbox-selection.js';
import { isAllowedStreamWebSocketOrigin, isAllowedWebSocketOrigin } from './ws-origin.js';
import { registerV1Routes } from './v1/routes.js';
import { TRPC_MAX_BODY_BYTES } from './constants.js';

export { TRPC_MAX_BODY_BYTES };

const app = new Hono<HonoContext>();

function createTerminalForwardRequest(
  request: Request,
  pathname: '/terminal/browser' | '/terminal/wrapper',
  ptyId: string,
  authorization?: string,
  utsSocket?: UtsSocketRecord
): Request {
  const url = new URL(request.url);
  url.pathname = pathname;
  url.search = '';
  url.searchParams.set('ptyId', ptyId);

  const headers = new Headers();
  for (const name of ['Upgrade', 'Connection', 'Sec-WebSocket-Key', 'Sec-WebSocket-Version']) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (authorization !== undefined) headers.set('Authorization', authorization);
  if (utsSocket !== undefined) setUtsSocketHeaders(headers, utsSocket);

  return new Request(url, { method: 'GET', headers });
}

/** The same upgrade with the redeemed UTS grant named on internal headers for the DO. */
function withUtsSocketHeaders(request: Request, utsSocket?: UtsSocketRecord): Request {
  const headers = new Headers(request.headers);
  setUtsSocketHeaders(headers, utsSocket);
  return new Request(request, { headers });
}

function webSocketUnavailable(
  error: unknown,
  route: '/stream' | '/terminal',
  stage: 'ticket' | 'upgrade'
): Response {
  if (!isTransientDurableObjectFailure(error)) throw error;

  const message =
    stage === 'ticket'
      ? 'WebSocket ticket verification temporarily unavailable'
      : 'WebSocket upgrade temporarily unavailable';
  logger.withFields({ route, stage }).warn(message);
  captureCloudAgentException(error, { operation: `${route}:${stage}` });
  return new Response(message, { status: 503 });
}

async function handleTerminalWebSocket(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'>
): Promise<Response> {
  const upgradeHeader = request.headers.get('Upgrade');
  if (upgradeHeader?.toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 });
  }

  const url = new URL(request.url);
  const cloudAgentSessionId = url.searchParams.get('cloudAgentSessionId');
  if (!cloudAgentSessionId) {
    logger.warn('/terminal: Missing cloudAgentSessionId parameter');
    return new Response('Missing cloudAgentSessionId parameter', { status: 400 });
  }

  const ptyId = url.searchParams.get('ptyId');
  if (!ptyId) {
    logger.withFields({ cloudAgentSessionId }).warn('/terminal: Missing ptyId parameter');
    return new Response('Missing ptyId parameter', { status: 400 });
  }
  if (!PtyIdSchema.safeParse(ptyId).success) {
    logger.withFields({ cloudAgentSessionId }).warn('/terminal: Invalid ptyId parameter');
    return new Response('Invalid ptyId parameter', { status: 400 });
  }

  if (!isAllowedWebSocketOrigin(env, request.headers.get('Origin'))) {
    logger.withFields({ cloudAgentSessionId, ptyId }).warn('/terminal: Origin not allowed');
    return new Response('Origin not allowed', { status: 403 });
  }

  const ticket = url.searchParams.get('ticket');
  if (!ticket) {
    logger.withFields({ cloudAgentSessionId }).warn('/terminal: Missing ticket');
    return new Response('Missing ticket', { status: 401 });
  }

  if (!isUtsTicket(ticket)) return new Response('Invalid ticket', { status: 401 });
  if (!isControlSession(cloudAgentSessionId)) return new Response('Not found', { status: 404 });
  const redeemed = await redeemUtsEntryTicket(
    env,
    ticket,
    { purpose: 'terminal', cloudAgentSessionId, ptyId },
    ctx
  );
  if (redeemed instanceof Response) {
    logger.withFields({ cloudAgentSessionId }).warn('/terminal: UTS ticket refused');
    return redeemed;
  }
  try {
    await requireCurrentSessionAccess({
      env,
      kiloUserId: redeemed.userId,
      cloudAgentSessionId,
      expectedOrganizationId: redeemed.organizationId,
    });
  } catch (error) {
    return projectSessionAccessHttpError(error);
  }
  const forwardRequest = createTerminalForwardRequest(
    request,
    '/terminal/browser',
    ptyId,
    undefined,
    {
      sub: redeemed.userId,
      sid: redeemed.sid,
      issuedAt: redeemed.redeemedAt,
      expiresAt: redeemed.sourceExpiresAt,
      ...(redeemed.organizationId ? { org: redeemed.organizationId } : {}),
    }
  );
  try {
    return await getSandboxSessionStub(env, redeemed.userId, cloudAgentSessionId).fetch(
      forwardRequest
    );
  } catch (error) {
    return webSocketUnavailable(error, '/terminal', 'upgrade');
  }
}

// A retired Vercel sandbox appended its request path, which can hold a secret,
// to `/scm/vercel/:sandboxId`. Log only that route until stored Vercel sessions are gone.
function loggableRequestPath(pathname: string): string {
  return pathname.startsWith('/scm/vercel/') ? '/scm/vercel/:sandboxId' : pathname;
}

app.use('*', async (c: Context<HonoContext>, next: Next) => {
  await withLogTags({ source: 'worker-entry' }, async () => {
    const url = new URL(c.req.url);
    logger.setTags({ method: c.req.method, path: loggableRequestPath(url.pathname) });
    await next();
  });
});

// Kilo 7.4.20 and current releases both append their own `/api/...` route to
// configured targets. Only a verified opaque handle may turn that otherwise
// ordinary Worker path into a facade request.
app.use('*', async (c: Context<HonoContext>, next: Next) => {
  const facadeBase = c.env.WORKER_URL
    ? runtimeCredentialProxyFacadeBaseUrl(c.env.WORKER_URL)
    : null;
  if (!facadeBase) return next();
  const facadePath = new URL(facadeBase).pathname.replace(/\/+$/, '');
  const requestPath = new URL(c.req.url).pathname;
  const path = facadePath
    ? requestPath.startsWith(`${facadePath}/`)
      ? requestPath.slice(facadePath.length)
      : null
    : requestPath;
  if (!path) return next();
  // This route remains available for already-issued configurations. A prefixed
  // deployment never supported it because Hono registers the legacy route at
  // the Worker root; root deployments retain the transition behavior.
  if (path.startsWith('/api/runtime-credential-proxy/')) return next();
  const handle = runtimeProxyAuthorization(c.req.raw);
  if (!handle) return next();
  const claims = await verifyRuntimeProxyIngress(c, handle, facadeBase);
  if (claims instanceof Response) return claims;
  if (!claims) return next();
  // Personal commit signing is served here, before any generic facade rewrite.
  if (path === GIT_SIGN_PATH) {
    if (c.req.method !== 'POST') return c.text('Method not allowed', 405);
    return handleGitCommitSigning(c, handle, claims);
  }
  if (path.startsWith(`${ISOLATED_REPOSITORY_INFERENCE_PREFIX}/`)) {
    const operation = path.slice(ISOLATED_REPOSITORY_INFERENCE_PREFIX.length + 1);
    if (
      c.req.method !== 'POST' ||
      !isUtsRuntimeHandle(handle) ||
      !parseRuntimeProxyOriginProof(c.req.header(RUNTIME_PROXY_ORIGIN_HEADER)) ||
      !isolatedRepositoryInferenceOperation(`/api/v1/${operation}`) ||
      new URL(c.req.url).search !== ''
    )
      return c.text('Not found', 404);
    return forwardRuntimeCredentialProxy(
      c,
      handle,
      claims,
      'provider',
      `/api/gateway/${operation}`,
      operation
    );
  }
  const route = inferRuntimeCredentialProxyRoute(path);
  if (!route) return c.text('Not found', 404);
  return forwardRuntimeCredentialProxy(c, handle, claims, route, path);
});

registerAwsStackProxyRoute(app);
registerV1Routes(app);

// RFC 9728 metadata of the STS service-token resource; 404 unless some guard admits STS.
app.get(
  INTERNAL_RESOURCE_METADATA_PATH,
  (c: Context<HonoContext>) => internalResourceMetadata(c.env) ?? c.notFound()
);

app.get(RESOURCE_METADATA_PATH, sessionReaderResourceMetadata);

app.get('/health', (c: Context<HonoContext>) => {
  return c.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

// Handle authentication is bearer-only; the URL contains neither a credential
// nor an upstream authority. Register before the broad facade routes.
app.all('/api/runtime-credential-proxy/:route/*', routeRuntimeCredentialProxy);

registerAwsSetupRoutes(app);

registerControlLogRoutes(app);
registerWorkspaceArtifactRoutes(app);
registerRuntimeArtifactRoutes(app);
registerStartupFailureRoute(app);
registerEnvironmentBuildRoutes(app);

app.get('/internal/code-review/billing/:type/:id', async (c: Context<HonoContext>) => {
  const unauthorized = await requireInternalApi(c, 'codeReviewBillingRead');
  if (unauthorized) return unauthorized;
  const subject = billingSubjectSchema.safeParse({
    type: c.req.param('type'),
    id: c.req.param('id'),
  });
  if (!subject.success) return c.text('Invalid billing owner', 400);
  const allocation = c.req.query('allocation');
  if (allocation !== undefined && !sandboxAllocationSchema.safeParse(allocation).success) {
    return c.text('Invalid compute allocation', 400);
  }
  if (allocation !== undefined) {
    const parsedAllocation = sandboxAllocationSchema.parse(allocation);
    const owner =
      subject.data.type === 'org'
        ? { userId: '', orgId: subject.data.id }
        : { userId: subject.data.id };
    if (getSandboxAllocationProvider(parsedAllocation) === 'aws-ec2') {
      if (
        await isReviewByocAllocationAvailable(c.env, owner, parsedAllocation, requestContext(c))
      ) {
        // BYOC compute is billed by the customer's cloud provider, not by Kilo.
        const policy: BillingPolicyAdmission['policy'] = 'exempt';
        return c.json(
          {
            enabled: false,
            policy,
            admitted: true,
            placement: 'byoc',
          } satisfies CodeReviewBillingStatus,
          200,
          {
            'Cache-Control': 'no-store',
          }
        );
      }
    }
  }
  const admission = await c.env.CONTAINER_USAGE_METER.getBillingPolicy({
    service: CODE_REVIEW_CONTAINERS_BILLING_SERVICE,
    subject: subject.data,
  });
  return c.json(
    {
      enabled: admission.policy === 'charged',
      policy: admission.policy,
      admitted: admission.admitted,
      placement: 'dedicated',
    } satisfies CodeReviewBillingStatus,
    200,
    { 'Cache-Control': 'no-store' }
  );
});

app.get('/internal/containers/billing/:type/:id/:instance', async (c: Context<HonoContext>) => {
  const unauthorized = await requireInternalApi(c, 'containerBillingRead');
  if (unauthorized) return unauthorized;
  const subject = billingSubjectSchema.safeParse({
    type: c.req.param('type'),
    id: c.req.param('id'),
  });
  if (!subject.success) return c.text('Invalid billing owner', 400);
  const instance = z.enum(CLOUDFLARE_CONTAINERS_INSTANCES).safeParse(c.req.param('instance'));
  if (!instance.success) return c.text('Invalid instance size', 400);
  const admission = await c.env.CONTAINER_USAGE_METER.getBillingPolicy({
    service: containersBillingIdentity(instance.data).service,
    subject: subject.data,
  });
  return c.json(
    {
      billingMode: admission.policy === 'charged' ? 'paid' : 'shadow',
      policy: admission.policy,
      admitted: admission.admitted,
    } satisfies ContainersBillingStatus,
    200,
    { 'Cache-Control': 'no-store' }
  );
});

app.get('/sandbox-control/:sandboxId', async (c: Context<HonoContext>) => {
  return admitSandboxWrapperUpgrade(
    c.req.raw,
    c.env,
    c.req.param('sandboxId') ?? '',
    requestContext(c)
  );
});

app.get('/sandbox-preview-tunnel/:sandboxId', async (c: Context<HonoContext>) => {
  return admitPreviewTunnelUpgrade(
    c.req.raw,
    c.env,
    c.req.param('sandboxId') ?? '',
    requestContext(c)
  );
});

// The wrapper's dial-back for one sandbox v1 terminal.
app.get(
  `${SANDBOX_TERMINAL_PATH_PREFIX}:sandboxId/:terminalId`,
  async (c: Context<HonoContext>) => {
    return admitSandboxTerminalUpgrade(
      c.req.raw,
      c.env,
      c.req.param('sandboxId') ?? '',
      c.req.param('terminalId') ?? '',
      requestContext(c)
    );
  }
);

app.get('/sandbox-terminal/:ownerId/:sessionId/:ptyId', async (c: Context<HonoContext>) => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.text('Expected WebSocket upgrade', 426);
  }

  const ownerId = c.req.param('ownerId');
  const sessionId = c.req.param('sessionId');
  const ptyId = c.req.param('ptyId');
  if (!ownerId) {
    return c.text('Invalid ownerId', 400);
  }
  if (!sessionId || !sessionIdSchema.safeParse(sessionId).success) {
    return c.text('Invalid sessionId', 400);
  }
  if (!ptyId || !PtyIdSchema.safeParse(ptyId).success) {
    return c.text('Invalid ptyId', 400);
  }

  const authorization = c.req.header('Authorization');
  if (!authorization || parseBearerCredential(authorization) === null) {
    return c.text('Invalid or missing Authorization header', 401);
  }

  // The session checks the wrapper capability, so an unknown session must be refused here:
  // addressing one would create a Durable Object for any caller.
  let known: { id: string }[];
  try {
    known = await getPgDb(c.env)
      .select({ id: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, ownerId),
          eq(cli_sessions_v2.cloud_agent_session_id, sessionId)
        )
      )
      .limit(1);
  } catch {
    return c.text('Terminal temporarily unavailable', 503);
  }
  if (known.length === 0) return c.text('Unauthorized', 401);

  const stub = getSandboxSessionStub(c.env, ownerId, sessionId);
  return stub.fetch(
    createTerminalForwardRequest(c.req.raw, '/terminal/wrapper', ptyId, authorization)
  );
});

function createSanitizedForwardRequest(
  request: Request,
  url: string | URL,
  headers: Headers,
  body?: BodyInit
): Request {
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
  };
  const method = request.method.toUpperCase();
  if ((body !== undefined || request.body) && method !== 'GET' && method !== 'HEAD') {
    init.body = body ?? request.body;
    init.duplex = 'half';
  }
  return new Request(url, init);
}

function runtimeProxyAuthorization(request: Request): string | null {
  const authorization = request.headers.get('Authorization');
  const match = authorization ? /^Bearer ([A-Za-z0-9._-]+)$/.exec(authorization) : null;
  return match?.[1] ?? null;
}

function runtimeProxyHeaders(request: Request, token: string, organizationId?: string): Headers {
  const headers = new Headers(request.headers);
  for (const name of [
    'Authorization',
    'X-API-Key',
    'API-Key',
    'X-Auth-Token',
    'Cookie',
    'Host',
    'Connection',
    'Proxy-Connection',
    'Keep-Alive',
    'Proxy-Authenticate',
    'Proxy-Authorization',
    'TE',
    'Trailer',
    'Transfer-Encoding',
    'Upgrade',
    'X-Kilocode-OrganizationId',
    RUNTIME_PROXY_ORIGIN_HEADER,
  ]) {
    headers.delete(name);
  }
  const attributionHeaders = new Set([
    FEATURE_HEADER,
    'x-kilocode-editorname',
    'x-kilocode-mode',
    'x-kilocode-machineid',
    'x-kilocode-taskid',
    'x-kilocode-projectid',
    'x-kilocode-version',
    'x-kilo-session',
    'x-kilo-request',
  ]);
  for (const name of [...headers.keys()]) {
    if (
      name.startsWith('proxy-') ||
      name.startsWith('x-forwarded-') ||
      name.startsWith('x-internal-') ||
      ((name.startsWith('x-kilo-') || name.startsWith('x-kilocode-')) &&
        !attributionHeaders.has(name)) ||
      name === 'forwarded' ||
      name === 'x-real-ip' ||
      name === 'x-kilocode-organizationid'
    ) {
      headers.delete(name);
    }
  }
  headers.set('Authorization', `Bearer ${token}`);
  if (organizationId) headers.set('X-Kilocode-OrganizationId', organizationId);
  return headers;
}

function sanitizeRuntimeProxyResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const name of [
    'Set-Cookie',
    'Connection',
    'Proxy-Connection',
    'Keep-Alive',
    'Proxy-Authenticate',
    'Proxy-Authorization',
    'TE',
    'Trailer',
    'Transfer-Encoding',
    'Upgrade',
  ]) {
    headers.delete(name);
  }
  headers.delete(RUNTIME_PROXY_ATTESTATION_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const GIT_SIGN_PATH = '/api/git-sign';
const GIT_SIGN_MAX_COMMIT_BYTES = 1_048_576;
const GIT_SIGN_BODY_READ_DEADLINE_MS = 15_000;

type GitSignLogFields = {
  logTag: 'cloud_agent_git_commit_sign_denied' | 'cloud_agent_git_commit_sign_failed';
  reason: string;
  sessionId: string;
  sandboxId?: string;
  provider?: string;
};

/** One structured line per refused or failed signing attempt. Never key or payload bytes. */
function logGitSign(fields: GitSignLogFields): void {
  logger
    .withFields({
      logTag: fields.logTag,
      reason: fields.reason,
      sessionId: fields.sessionId,
      ...(fields.sandboxId === undefined ? {} : { sandboxId: fields.sandboxId }),
      ...(fields.provider === undefined ? {} : { provider: fields.provider }),
    })
    .warn('Personal commit signing request failed');
}

/**
 * Signs one raw commit object with the user's personal key. The bytes are read
 * and validated before any quota is consumed, the identity comes only from the
 * sealed capability, and every refusal has a fixed status and a structured log.
 */
async function handleGitCommitSigning(
  c: Context<HonoContext>,
  handle: string,
  claims: RuntimeProxyHandleClaims
): Promise<Response> {
  if (!isControlSession(claims.sessionId)) return c.text('Unauthorized', 401);
  const commitBytes = await consumeBoundedRequestBodyBytes(
    c.req.raw,
    GIT_SIGN_MAX_COMMIT_BYTES,
    GIT_SIGN_BODY_READ_DEADLINE_MS
  );
  if (commitBytes === undefined) {
    logGitSign({
      logTag: 'cloud_agent_git_commit_sign_denied',
      reason: 'payload_unreadable',
      sessionId: claims.sessionId,
    });
    return c.text('Invalid request', 400);
  }
  // A malformed commit or a tag object must cost no quota and reach no signer.
  const validation = validateGitCommitForSigning(commitBytes);
  if (!validation.ok) {
    logGitSign({
      logTag: 'cloud_agent_git_commit_sign_denied',
      reason: validation.reason,
      sessionId: claims.sessionId,
    });
    return c.text('Invalid request', 400);
  }
  const originProof = parseRuntimeProxyOriginProof(c.req.header(RUNTIME_PROXY_ORIGIN_HEADER));
  let authorization: SessionGitCommitSigningAuthorization;
  try {
    authorization = await getSandboxSessionStub(
      c.env,
      claims.userId,
      claims.sessionId
    ).authorizeGitCommitSigning(handle, originProof);
  } catch {
    logGitSign({
      logTag: 'cloud_agent_git_commit_sign_failed',
      reason: 'session_authorization_unavailable',
      sessionId: claims.sessionId,
    });
    return c.text('Signing unavailable', 503);
  }
  if (authorization.type === 'unavailable') {
    logGitSign({
      logTag: 'cloud_agent_git_commit_sign_failed',
      reason: 'sandbox_authorization_unavailable',
      sessionId: claims.sessionId,
    });
    return c.text('Signing unavailable', 503);
  }
  if (authorization.type === 'denied') {
    // Sandbox-level denials already logged with their provider and sandbox ids.
    if (
      authorization.reason === 'handle_invalid' ||
      authorization.reason === 'runtime_binding_changed'
    ) {
      logGitSign({
        logTag: 'cloud_agent_git_commit_sign_denied',
        reason: authorization.reason,
        sessionId: claims.sessionId,
        ...(authorization.sandboxId === undefined ? {} : { sandboxId: authorization.sandboxId }),
      });
    }
    return c.text(
      authorization.reason === 'quota_exceeded' ? 'Signing quota exceeded' : 'Signing denied',
      authorization.reason === 'quota_exceeded' ? 429 : 403,
      { 'Cache-Control': 'no-store' }
    );
  }
  let result: Awaited<ReturnType<Env['GIT_COMMIT_SIGNER']['signGitCommit']>>;
  try {
    result = await c.env.GIT_COMMIT_SIGNER.signGitCommit({
      capability: authorization.capability,
      outboundContainerId: authorization.outboundContainerId,
      commitBytes,
    });
  } catch {
    logGitSign({
      logTag: 'cloud_agent_git_commit_sign_failed',
      reason: 'signer_unavailable',
      sessionId: claims.sessionId,
      sandboxId: authorization.sandboxId,
      provider: authorization.provider,
    });
    return c.text('Signing unavailable', 503);
  }
  if (!result.success) {
    logGitSign({
      logTag: 'cloud_agent_git_commit_sign_failed',
      reason: result.reason,
      sessionId: claims.sessionId,
      sandboxId: authorization.sandboxId,
      provider: authorization.provider,
    });
    const quotaExceeded = result.reason === 'quota_exceeded';
    return c.text(
      quotaExceeded ? 'Signing quota exceeded' : 'Signing denied',
      quotaExceeded ? 429 : result.reason === 'signing_unavailable' ? 503 : 403,
      { 'Cache-Control': 'no-store' }
    );
  }
  return c.text(result.signature, 200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
}

async function verifyRuntimeProxyIngress(
  c: Context<HonoContext>,
  handle: string,
  facadeBase: string | null
) {
  const issuer = resolveRuntimeHandleIssuer(c.env.RUNTIME_HANDLE_ISSUER);
  const method = runtimeHandleVerificationMethod(issuer, handle);
  if (method === null) return c.text('Unauthorized', 401);
  if (
    method === 'uts' &&
    (!facadeBase || new URL(c.req.url).origin !== new URL(facadeBase).origin)
  ) {
    return c.text('Unauthorized', 401);
  }
  try {
    return await verifyRuntimeCredentialProxyHandle(c.env, handle, requestContext(c));
  } catch (error) {
    if (!(error instanceof RuntimeHandleVerificationUnavailable)) throw error;
    return c.text('Runtime credential proxy unavailable', 503, { 'Retry-After': '1' });
  }
}

async function routeRuntimeCredentialProxy(c: Context<HonoContext>): Promise<Response> {
  const handle = runtimeProxyAuthorization(c.req.raw);
  if (!handle) return c.text('Unauthorized', 401);
  const claims = await verifyRuntimeProxyIngress(
    c,
    handle,
    c.env.WORKER_URL ? runtimeCredentialProxyFacadeBaseUrl(c.env.WORKER_URL) : null
  );
  if (claims instanceof Response) return claims;
  if (!claims) return c.text('Unauthorized', 401);
  const route = c.req.param('route');
  const prefix = `/api/runtime-credential-proxy/${route}/`;
  const requestPath = new URL(c.req.url).pathname;
  if (!requestPath.startsWith(prefix)) return c.text('Not found', 404);
  const path = `/${requestPath.slice(prefix.length).replace(/^\/+/, '')}`;
  if (route !== 'backend' && route !== 'provider' && route !== 'ingest' && route !== 'exa')
    return c.text('Not found', 404);
  return forwardRuntimeCredentialProxy(c, handle, claims, route, path);
}

async function forwardRuntimeCredentialProxy(
  c: Context<HonoContext>,
  handle: string,
  claims: RuntimeProxyHandleClaims,
  route: RuntimeCredentialProxyRoute,
  pathname: string,
  isolatedInference?: string
): Promise<Response> {
  if (!claims || !isControlSession(claims.sessionId)) return c.text('Unauthorized', 401);
  const correlation = { sessionId: claims.sessionId, kiloSessionId: claims.kiloSessionId };
  const requestShape = (organizationId: string | undefined) =>
    runtimeProxyRequestShape({
      route,
      method: c.req.method,
      path: pathname,
      organizationId,
      kiloSessionId: claims.kiloSessionId,
    });
  // One diagnostic per refused request: the path, method or body has no allowlist entry.
  const rejectRoute = (organizationId: string | undefined): Response => {
    logRuntimeProxyRequestFailed({
      upstreamAttempted: false,
      rejectionStage: 'route',
      request: requestShape(organizationId),
      ...correlation,
    });
    return c.text('Not found', 404);
  };
  // Decode the path once. The destination below and every route allowlist read
  // this decoded path, so the token audience always matches the upstream.
  const classified = classifyRuntimeCredentialProxyPath(route, pathname, {
    botRuntime: 'runtime' in claims && claims.runtime === 'bot',
  });
  if (!classified) return rejectRoute(undefined);
  const { path, audience: destination } = classified;
  const inferencePath = runtimeProxyGatewayInferencePath(route, c.req.method, path);
  const rootExport =
    route === 'ingest' &&
    c.req.method === 'GET' &&
    path === `/api/session/${claims.kiloSessionId}/export` &&
    new URL(c.req.url).search === '';
  let bodyText: string | undefined;
  if (isolatedInference !== undefined) {
    bodyText = (await isolatedInferenceBody(c.req.raw)) ?? undefined;
    if (bodyText === undefined) return rejectRoute(undefined);
  }
  // Session creation reads its body only on the literal path, as before. An
  // encoded alias gets no body, so every create allowlist refuses it.
  if (route === 'ingest' && pathname === '/api/session' && c.req.method === 'POST') {
    bodyText = (await readBoundedBody(c.req.raw, 8192)) ?? undefined;
    if (bodyText === undefined) return rejectRoute(undefined);
  }
  let credential: RuntimeProxyGrantResolution;
  const ingressVerified = isUtsRuntimeHandle(handle) && 'fence' in claims ? claims : undefined;
  const sessionStub = getSandboxSessionStub(c.env, claims.userId, claims.sessionId);
  const originProof = parseRuntimeProxyOriginProof(c.req.header(RUNTIME_PROXY_ORIGIN_HEADER));
  const target = rootExport ? 'ingest-binding' : destination;
  const allowUtsInference = inferencePath !== null;
  try {
    credential =
      ingressVerified !== undefined
        ? await sessionStub.resolveRuntimeCredentialProxyGrant(
            handle,
            originProof,
            target,
            allowUtsInference,
            undefined,
            undefined,
            ingressVerified
          )
        : allowUtsInference
          ? await sessionStub.resolveRuntimeCredentialProxyGrant(handle, originProof, target, true)
          : await sessionStub.resolveRuntimeCredentialProxyGrant(handle, originProof, target);
  } catch {
    return c.text('Credential unavailable', 503);
  }
  if (!credential) return c.text('Unauthorized', 401);
  if ('type' in credential) {
    if (credential.type === 'unavailable') {
      return c.text('Credential unavailable', 503, { 'Retry-After': '1' });
    }
    return c.json(
      { error: { code: 'runtime_authorization_denied', message: 'Runtime authorization denied' } },
      403,
      { 'Cache-Control': 'no-store' }
    );
  }
  const isolatedUpstream =
    isolatedInference === undefined
      ? undefined
      : isolatedRepositoryGatewayUrl(c.env.ENVIRONMENT, isolatedInference);
  if (isolatedUpstream === null) return c.text('Credential unavailable', 503);
  if (credential.utsInference) {
    if (!inferencePath || destination !== 'kilo-gateway')
      return rejectRoute(credential.organizationId);
    const environment = UtsEnvironmentSchema.safeParse(c.env.ENVIRONMENT);
    const origin = environment.success && resourceOriginOf(environment.data, destination);
    if (!origin) return c.text('Credential unavailable', 503);
    const upstream = isolatedUpstream ?? new URL(inferencePath, origin);
    upstream.search = new URL(c.req.url).search;
    const headers = runtimeProxyHeaders(c.req.raw, credential.token, credential.organizationId);
    headers.delete(RUNTIME_PROXY_ATTESTATION_HEADER);
    try {
      return sanitizeRuntimeProxyResponse(
        await fetch(createSanitizedForwardRequest(c.req.raw, upstream, headers, bodyText), {
          redirect: 'manual',
        })
      );
    } catch {
      return c.text('Upstream unavailable', 502);
    }
  }
  if (rootExport && credential.botRuntime === true) {
    // The wrapper restores this exact root over the trusted binding, not with a Gateway bearer.
    try {
      const response = await c.env.SESSION_INGEST.fetch(
        new Request(
          `https://session-ingest/internal/session/${encodeURIComponent(claims.kiloSessionId)}/export`,
          {
            headers: {
              ...(await sessionIngestAuthHeaders(c.env, requestContext(c))),
              'X-Kilo-User-Id': credential.runtimeAuthorization.userId,
            },
            redirect: 'manual',
          }
        )
      );
      return sanitizeRuntimeProxyResponse(response);
    } catch {
      return c.text('Upstream unavailable', 502);
    }
  }
  if (!runtimeTokenFitsDestination(credential.token, destination)) {
    logRuntimeProxyRequestFailed({
      upstreamAttempted: false,
      rejectionStage: 'token',
      request: requestShape(credential.organizationId),
      ...correlation,
    });
    return c.text('Credential unavailable', 503);
  }
  const derivedTargets = deriveKiloSandboxTargets(c.env, credential.token, { requireHttps: true });
  const targets = derivedTargets.success
    ? derivedTargets.targets
    : deriveLoopbackFacadeTargets(c.env);
  if (!targets) return c.text('Not found', 404);

  const search = new URL(c.req.url).search;
  const scopeView = route === 'ingest' ? credential.scopeView : undefined;
  let scopedV1 = false;
  let scopedV2Headers: Record<string, string> | null = null;
  let upstream: URL | null;
  if (scopeView !== undefined) {
    const adopted = resolveRuntimeCredentialProxyScopeIngestRoute({
      targets: targets,
      route,
      method: c.req.method,
      pathname: path,
      search,
      memberRootKiloSessionIds: scopeView.memberRoots.map(root => root.kiloSessionId),
      organizationId: credential.organizationId,
      contentType: c.req.header('content-type'),
      bodyText,
    });
    if (adopted === null) return rejectRoute(credential.organizationId);
    upstream = adopted.upstream;
    if (adopted.kind === 'scoped') {
      const v2Headers = encodeCloudAgentSessionScopeV2ViewHeaders(scopeView);
      if (v2Headers === null) return c.text('Credential unavailable', 503);
      scopedV2Headers = v2Headers;
    }
  } else {
    const scopedUpstream = resolveRuntimeCredentialProxyScopedIngestRoute({
      targets: targets,
      route,
      method: c.req.method,
      pathname: path,
      search,
      kiloSessionId: claims.kiloSessionId,
      organizationId: credential.organizationId,
      contentType: c.req.header('content-type'),
      bodyText,
    });
    scopedV1 = scopedUpstream !== null;
    upstream =
      scopedUpstream ??
      runtimeCredentialProxyUpstream(
        targets,
        route,
        c.req.method,
        path,
        search,
        claims.kiloSessionId,
        credential.organizationId,
        c.req.header('content-type'),
        bodyText
      );
  }
  if (!upstream) return rejectRoute(credential.organizationId);
  upstream = isolatedUpstream ?? upstream;
  try {
    // The route allowlist is resolved above before a proof is issued.
    const nextAuthSecret = await readCloudAgentNextSecret(
      c.env,
      'NEXTAUTH_SECRET',
      requestContext(c)
    );
    if (!nextAuthSecret) throw new Error('Authentication unavailable');
    const proof = await issueRuntimeProxyAttestation({
      secret: nextAuthSecret,
      audience: destination,
      bearer: credential.token,
      ...credential.runtimeAuthorization,
    });
    const headers = runtimeProxyHeaders(c.req.raw, credential.token, credential.organizationId);
    headers.set(RUNTIME_PROXY_ATTESTATION_HEADER, proof);
    const request = createSanitizedForwardRequest(c.req.raw, upstream, headers, bodyText);
    const response =
      scopedV2Headers !== null
        ? await forwardCloudAgentSessionScopeV2Request(request, c.env, {
            authorization: `Bearer ${credential.token}`,
            scopeHeaders: scopedV2Headers,
            runtimeProxyAttestation: proof,
          })
        : scopedV1
          ? await forwardCloudAgentSessionScopeRequest(request, c.env, {
              authorization: `Bearer ${credential.token}`,
              sessionIngestScope: {
                cloudAgentSessionId: claims.sessionId,
                rootKiloSessionId: claims.kiloSessionId,
              },
              runtimeProxyAttestation: proof,
            })
          : await fetch(request, { redirect: 'manual' });
    if (!response.ok) {
      logRuntimeProxyRequestFailed({
        upstreamAttempted: true,
        upstreamStatus: response.status,
        evidence: await readUpstreamFailureEvidence(response),
        request: requestShape(credential.organizationId),
        ...correlation,
      });
    }
    return sanitizeRuntimeProxyResponse(response);
  } catch {
    return c.text('Upstream unavailable', 502);
  }
}

function stripPublicCredentialHeaders(headers: Headers): Headers {
  const sanitized = new Headers(headers);
  sanitized.delete('Authorization');
  sanitized.delete('Cookie');
  sanitized.delete(KILO_FACADE_USER_ID_HEADER);
  sanitized.delete(KILO_FACADE_AUTH_TOKEN_HEADER);
  sanitized.delete(KILO_FACADE_TENANT_HEADER);
  return sanitized;
}

async function routeToUserKiloFacade(
  c: Context<HonoContext>,
  userId: string,
  authToken: string,
  tenant?: HostedTenant
): Promise<Response> {
  const doId = c.env.USER_KILO_FACADE.idFromName(userId);
  const stub = c.env.USER_KILO_FACADE.get(doId);
  const headers = stripPublicCredentialHeaders(c.req.raw.headers);
  headers.set(KILO_FACADE_USER_ID_HEADER, userId);
  headers.set(KILO_FACADE_AUTH_TOKEN_HEADER, authToken);
  if (tenant) headers.set(KILO_FACADE_TENANT_HEADER, tenant.organizationId ?? 'personal');
  const request = createSanitizedForwardRequest(c.req.raw, c.req.url, headers);
  return stub.fetch(request);
}

function isKiloEventStreamResponse(pathname: string, response: Response): boolean {
  if (!response.ok || !response.body) return false;
  if (
    pathname === '/kilo/event' ||
    pathname === '/kilo/global/event' ||
    pathname === '/kilo/cloud-agent/event'
  ) {
    return true;
  }
  const contentType = response.headers.get('content-type');
  return contentType !== null && contentType.toLowerCase().startsWith('text/event-stream');
}

function legacyTokenExpiresAtMs(token: string): number | undefined {
  const { exp } = decodeJwt(token);
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined;
}

async function routeAuthenticatedKiloFacade(c: Context<HonoContext>): Promise<Response> {
  const url = new URL(c.req.url);
  const hosted = await hostedCliAuth(c, url);
  if (hosted instanceof Response) return hosted;
  if (hosted) {
    const response = await routeToUserKiloFacade(c, hosted.userId, hosted.token, hosted.tenant);
    return hosted.bindStream ? hosted.bindStream(response) : response;
  }
  const ctx = requestContext(c);
  const env = c.env;
  const nextAuthSecret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(
    () => null
  );
  const authResult = await validateKiloToken(c.req.header('Authorization') ?? null, {
    secret: nextAuthSecret,
    connectionString: env.HYPERDRIVE.connectionString,
    workerEnv: env.ENVIRONMENT,
  });
  if (!authResult.success) {
    return c.text(authResult.error, authResult.unavailable ? 503 : 401);
  }
  if (authResult.cloudAgentAuthority)
    return c.text('Cloud Agent authority only permits preparation', 403);
  if (authResult.tokenPurpose !== 'internal-service' && authResult.internalApiUse !== true) {
    observeUserAuth('cloud-agent-next', 'hosted_cli', 'legacy');
  }
  // A legacy control token that signed an organization keeps that tenant in
  // the facade: dropping it would let the token read personal sessions. A
  // genuinely unbound legacy credential stays unbound (no tenant header).
  const response = await routeToUserKiloFacade(
    c,
    authResult.userId,
    authResult.token,
    authResult.organizationId === undefined
      ? undefined
      : { organizationId: authResult.organizationId }
  );
  if (!isKiloEventStreamResponse(url.pathname, response)) {
    return response;
  }
  const connectionString = env.HYPERDRIVE.connectionString;
  const bearer = `Bearer ${authResult.token}`;
  return bindStream(
    response,
    legacyTokenExpiresAtMs(authResult.token),
    async () => {
      try {
        const liveSecret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx);
        const revalidated = await validateKiloToken(bearer, {
          secret: liveSecret,
          connectionString,
          workerEnv: env.ENVIRONMENT,
        });
        return revalidated.success && !revalidated.cloudAgentAuthority;
      } catch {
        return false;
      }
    },
    STREAM_REVALIDATION_MS
  );
}

app.all('/kilo', routeAuthenticatedKiloFacade);
app.all('/kilo/*', routeAuthenticatedKiloFacade);

// TODO: I think this and /terminal share a bit of code. Could be worth extracting to middleware or just a common method?
app.get('/stream', async (c: Context<HonoContext>) => {
  const upgradeHeader = c.req.header('Upgrade');
  if (upgradeHeader?.toLowerCase() !== 'websocket') {
    return c.text('Expected WebSocket upgrade', 426);
  }

  const url = new URL(c.req.url);
  const cloudAgentSessionId = url.searchParams.get('cloudAgentSessionId');
  if (!cloudAgentSessionId) {
    logger.warn('/stream: Missing cloudAgentSessionId parameter');
    return c.text('Missing cloudAgentSessionId parameter', 400);
  }

  if (!isAllowedStreamWebSocketOrigin(c.env, c.req.header('Origin'))) {
    logger.withFields({ cloudAgentSessionId }).warn('/stream: Origin not allowed');
    return c.text('Origin not allowed', 403);
  }

  const filterError = streamFilterQueryError(url);
  if (filterError !== null) {
    logger.withFields({ cloudAgentSessionId }).warn('/stream: Invalid stream filters');
    return c.text(filterError, 400);
  }

  const ticket = url.searchParams.get('ticket');
  if (!ticket) {
    logger.withFields({ cloudAgentSessionId }).warn('/stream: Missing ticket');
    return c.text('Missing ticket', 401);
  }

  if (isUtsTicket(ticket)) {
    if (!isControlSession(cloudAgentSessionId)) return c.text('Not found', 404);
    const redeemed = await redeemUtsEntryTicket(
      c.env,
      ticket,
      { purpose: 'stream', cloudAgentSessionId },
      { waitUntil: promise => c.executionCtx.waitUntil(promise) }
    );
    if (redeemed instanceof Response) {
      logger.withFields({ cloudAgentSessionId }).warn('/stream: UTS ticket refused');
      return redeemed;
    }
    try {
      await requireCurrentSessionAccess({
        env: c.env,
        kiloUserId: redeemed.userId,
        cloudAgentSessionId,
        expectedOrganizationId: redeemed.organizationId,
      });
    } catch (error) {
      return projectSessionAccessHttpError(error);
    }
    try {
      return await getSandboxSessionStub(c.env, redeemed.userId, cloudAgentSessionId).fetch(
        withUtsSocketHeaders(c.req.raw, {
          sub: redeemed.userId,
          sid: redeemed.sid,
          issuedAt: redeemed.redeemedAt,
          expiresAt: redeemed.sourceExpiresAt,
          ...(redeemed.organizationId ? { org: redeemed.organizationId } : {}),
        })
      );
    } catch (error) {
      return webSocketUnavailable(error, '/stream', 'upgrade');
    }
  }

  if (ticket.startsWith(DISCORD_RUN_STREAM_TICKET_PREFIX)) {
    let target: DiscordStreamTarget | null;
    try {
      target = await redeemDiscordRunStream(c.env, requestContext(c), cloudAgentSessionId, ticket);
    } catch (error) {
      return webSocketUnavailable(error, '/stream', 'ticket');
    }
    if (!target) return c.text('Invalid ticket', 401);
    try {
      await requireCurrentSessionAccess({
        env: c.env,
        kiloUserId: target.subject,
        cloudAgentSessionId,
        expectedOrganizationId: target.organizationId,
        expectedKiloSessionId: target.kiloSessionId,
      });
    } catch (error) {
      return projectSessionAccessHttpError(error);
    }
    try {
      const session = getSandboxSessionStub(c.env, target.subject, cloudAgentSessionId);
      if (!(await session.isDiscordRunStreamLive(target.kiloSessionId, target.organizationId))) {
        return c.text('Invalid ticket', 401);
      }
      return await session.fetch(withUtsSocketHeaders(c.req.raw));
    } catch (error) {
      return webSocketUnavailable(error, '/stream', 'upgrade');
    }
  }

  const streamTicketSecret = await readCloudAgentStreamTicketSecret(c.env, requestContext(c));
  if (!streamTicketSecret) {
    logger
      .withFields({ cloudAgentSessionId })
      .warn('/stream: CLOUD_AGENT_STREAM_TICKET_SECRET is not configured on the worker');
    return c.text('CLOUD_AGENT_STREAM_TICKET_SECRET is not configured on the worker', 401);
  }
  const ticketResult = validateStreamTicket(ticket, streamTicketSecret, STREAM_TICKET_AUDIENCE);
  if (!ticketResult.success) {
    logger
      .withFields({ cloudAgentSessionId, error: ticketResult.error })
      .warn('/stream: Ticket validation failed');
    return c.text(ticketResult.error, 401);
  }

  const userId = ticketResult.payload.userId;
  if (!userId) {
    logger.withFields({ cloudAgentSessionId }).warn('/stream: Invalid ticket - missing userId');
    return c.text('Invalid ticket: missing userId', 401);
  }

  if (ticketResult.payload.purpose && ticketResult.payload.purpose !== 'stream') {
    logger.withFields({ cloudAgentSessionId, userId }).warn('/stream: Invalid ticket purpose');
    return c.text('Invalid ticket purpose', 403);
  }

  const ticketCloudAgentSessionId =
    ticketResult.payload.cloudAgentSessionId ?? ticketResult.payload.sessionId;
  if (ticketCloudAgentSessionId !== cloudAgentSessionId) {
    logger
      .withFields({ cloudAgentSessionId, ticketCloudAgentSessionId })
      .warn('/stream: Session mismatch between URL and ticket');
    return c.text('Session mismatch', 403);
  }

  if (!isControlSession(cloudAgentSessionId)) {
    logger.withFields({ cloudAgentSessionId, userId }).warn('/stream: Legacy session rejected');
    return c.text('Not found', 404);
  }

  try {
    await requireCurrentSessionAccess({
      env: c.env,
      kiloUserId: userId,
      cloudAgentSessionId,
      expectedOrganizationId: ticketResult.payload.organizationId ?? null,
      expectedKiloSessionId: ticketResult.payload.kiloSessionId,
    });
  } catch (error) {
    return projectSessionAccessHttpError(error);
  }

  const { utsGrantId, utsGrantIssuedAt, utsGrantExpiresAt, utsGrantKid, iat } =
    ticketResult.payload;
  let utsSocket: UtsSocketRecord | undefined;
  if (utsGrantId !== undefined) {
    const issuedAt = utsGrantIssuedAt ?? iat;
    if (
      issuedAt === undefined ||
      utsGrantExpiresAt === undefined ||
      utsGrantExpiresAt * 1000 <= Date.now()
    ) {
      return c.text('UTS grant expired or incomplete', 401);
    }
    utsSocket = {
      sub: userId,
      sid: utsGrantId,
      issuedAt,
      expiresAt: utsGrantExpiresAt,
      kid: utsGrantKid,
      ...(ticketResult.payload.organizationId ? { org: ticketResult.payload.organizationId } : {}),
    };
    const verdict = await checkUtsSocketRevocation(
      c.env,
      promise => c.executionCtx.waitUntil(promise),
      utsSocket
    ).catch(() => 'unavailable' as const);
    if (verdict === 'unavailable') return c.text('Session check unavailable', 503);
    if (verdict === 'revoked' || utsGrantExpiresAt * 1000 <= Date.now())
      return c.text('Invalid UTS grant', 401);
  }

  const nonce = ticketResult.payload.nonce;
  if (!nonce) {
    logger.withFields({ cloudAgentSessionId, userId }).warn('/stream: Missing ticket nonce');
    return c.text('Missing ticket nonce', 401);
  }
  let consumed: boolean;
  try {
    consumed = await consumeStreamTicketNonce(c.env, nonce, ticketResult.payload.exp * 1000);
  } catch (error) {
    return webSocketUnavailable(error, '/stream', 'ticket');
  }
  if (!consumed) {
    logger.withFields({ cloudAgentSessionId, userId }).warn('/stream: Ticket nonce already used');
    return c.text('Ticket nonce already used', 401);
  }

  logger.withFields({ cloudAgentSessionId, userId }).info('/stream: WebSocket upgrade authorized');

  try {
    const forwardRequest = withUtsSocketHeaders(c.req.raw, utsSocket);
    return await getSandboxSessionStub(c.env, userId, cloudAgentSessionId).fetch(forwardRequest);
  } catch (error) {
    return webSocketUnavailable(error, '/stream', 'upgrade');
  }
});

app.get('/terminal', async (c: Context<HonoContext>) => {
  return handleTerminalWebSocket(c.req.raw, c.env, {
    waitUntil: promise => c.executionCtx.waitUntil(promise),
  });
});

/** Concurrent revocation closes per wave. */
const ORG_STREAM_CLOSE_CONCURRENCY = 8;

app.post(
  '/internal/streams/close',
  bodyLimit({ maxSize: 16 * 1024 }),
  async (c: Context<HonoContext>) => {
    const unauthorized = await requireInternalApi(c, 'streamsClose');
    if (unauthorized) return unauthorized;

    const body = (await c.req.json().catch(() => null)) as {
      userId?: unknown;
      organizationId?: unknown;
    } | null;
    const userId = body?.userId;
    const organizationId = body?.organizationId;
    if (
      typeof userId !== 'string' ||
      userId.length === 0 ||
      typeof organizationId !== 'string' ||
      organizationId.length === 0
    ) {
      return c.text('Invalid request', 400);
    }

    const db = getPgDb(c.env);
    const rows = await db
      .select({ cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, userId),
          eq(cli_sessions_v2.organization_id, organizationId),
          isNotNull(cli_sessions_v2.cloud_agent_session_id)
        )
      );

    // The caller bounds this request, and a close that has a route to retire can
    // refresh the provider policy or stop its sandbox. Matching closes therefore
    // run in waves of eight, so the sessions of one wave share the caller's
    // budget and the request keeps a bounded number of concurrent DO calls.
    const sessionIds = rows.flatMap(row => {
      const sessionId = row.cloudAgentSessionId;
      return sessionId && isControlSession(sessionId) ? [sessionId] : [];
    });
    for (let index = 0; index < sessionIds.length; index += ORG_STREAM_CLOSE_CONCURRENCY) {
      await Promise.all(
        sessionIds.slice(index, index + ORG_STREAM_CLOSE_CONCURRENCY).map(async sessionId => {
          try {
            await getSandboxSessionStub(c.env, userId, sessionId).closeOrgStreams(organizationId);
          } catch (error) {
            // One session's failed close (an unreachable Durable Object, or a
            // release that could not finish) must not stop the others. Every
            // later grant is issued only on a current membership, so authority
            // ends at the next issuance: until then the session keeps the grant
            // it already holds.
            logger
              .withFields({
                cloudAgentSessionId: sessionId,
                userId,
                error: error instanceof Error ? error.message : String(error),
              })
              .error('/internal/streams/close: session close failed');
          }
        })
      );
    }

    return c.body(null, 204);
  }
);

// Home widget identity read for the trusted web backend only: the internal key
// gates the route, the body names the exact owned session, and the response
// carries a one-way binding plus the pending request's command as one trimmed
// line, never the raw permission or any mutation authority.
app.post(
  '/internal/widgets/approval-key',
  bodyLimit({ maxSize: 16 * 1024 }),
  async (c: Context<HonoContext>) => {
    const unauthorized = await requireInternalApi(c, 'widgetApprovalKeyRead');
    if (unauthorized) return unauthorized;

    const parsed = widgetApprovalKeyRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.text('Invalid request', 400);
    }

    let approval: WidgetApproval;
    try {
      approval = await readWidgetApprovalKey(c.env, parsed.data);
    } catch (error) {
      // Ownership refusals (403) and an unavailable access read (503) come from
      // `requireCurrentSessionAccess`; anything else is a DO failure (500).
      if (error instanceof TRPCError) return projectSessionAccessHttpError(error);
      throw error;
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ approvalKey: approval.approvalKey, command: approval.command });
  }
);

// Batched form of the same identity read for followed session cards: every
// target is checked against the shared user and organization scope in one
// access read, inaccessible or mispaired entries answer with null fields, and
// one session's DO failure isolates to that entry.
app.post(
  '/internal/widgets/approval-keys',
  bodyLimit({ maxSize: 64 * 1024 }),
  async (c: Context<HonoContext>) => {
    const unauthorized = await requireInternalApi(c, 'widgetApprovalKeyRead');
    if (unauthorized) return unauthorized;

    const parsed = widgetApprovalKeysRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.text('Invalid request', 400);
    }

    let approvals: WidgetApproval[];
    try {
      approvals = await readWidgetApprovalKeys(c.env, parsed.data);
    } catch (error) {
      // A transient access lookup (503) comes from `resolveCurrentSessionsAccess`;
      // anything else is an unexpected failure (500).
      if (error instanceof TRPCError) return projectSessionAccessHttpError(error);
      throw error;
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ approvals });
  }
);

app.use('/trpc/*', authMiddleware);
app.use(
  '/trpc/*',
  bodyLimit({
    maxSize: TRPC_MAX_BODY_BYTES,
    onError: () => buildTrpcErrorResponse(413, 'Request body is too large'),
  })
);
app.use('/trpc/*', balanceMiddleware);

app.use(
  '/trpc/*',
  trpcServer({
    router: appRouter,
    endpoint: '/trpc',
    createContext: createTrpcContext,
    onError: ({
      error,
      path,
      ctx,
    }: {
      error: Error;
      path?: string;
      ctx?: Pick<TRPCContext, 'userId' | 'validatedSessionAccess'>;
    }) => {
      reportTrpcFailure(error, path, ctx);
    },
    responseMeta: ({ errors }) => {
      // A service-token refusal already built the challenge and retry hints the client needs;
      // the tRPC envelope must not drop them.
      const headers = new Headers();
      for (const error of errors) {
        const refusal = serviceTokenRefusalHeaders(error.cause);
        if (refusal === null) continue;
        for (const [name, value] of Object.entries(refusal)) headers.set(name, value);
      }
      return { headers };
    },
  })
);

app.notFound(createNotFoundHandler());
const errorHandler = createWorkerErrorHandler(logger);
app.onError((error, c) => {
  captureCloudAgentException(error, { operation: 'http', userId: c.get('userId') });
  return errorHandler(error, c);
});

export const REPORT_RETENTION_CRON = '17 2 * * *';
export const OUTCOME_AGGREGATE_CRON = '*/5 * * * *';
// Cloudflare has been observed to keep firing a previously configured `*/3` trigger after a
// deploy changed it to `*/5`. Accept both so a stale trigger cannot silently disable collection;
// the collector floors `scheduledTime` to 5-minute buckets, so extra ticks only repeat a bucket.
export const OUTCOME_AGGREGATE_CRONS = new Set([OUTCOME_AGGREGATE_CRON, '*/3 * * * *']);

function serve(incoming: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
  // The preview marker selects the physical sandbox DO's port path, so a client
  // copy never passes ingress, whichever route later forwards the request.
  const request = withoutPreviewMarkers(incoming);
  const traceContext = parseTraceContext(request.headers);
  return runWithTraceContext(traceContext, () => {
    const url = new URL(request.url);
    if (matchPreviewHost(url.hostname, env.PREVIEW_HOST_SUFFIX) !== null) {
      return handlePreviewRequest(request, env, undefined, ctx);
    }
    if (url.pathname === UTS_PREVIEW_OPEN_PATH) {
      return handlePreviewOpen(request, env, ctx);
    }
    if (
      url.pathname === '/terminal' &&
      request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
    ) {
      return handleTerminalWebSocket(request, env, ctx);
    }

    return app.fetch(request, env, ctx);
  });
}

const worker = {
  fetch: serve,
  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    if (batch.queue.startsWith('cloud-agent-next-callback-queue')) {
      const consumer = createCallbackQueueConsumer(env, ctx);
      return consumer(batch);
    }
    if (CLOUD_AGENT_REPORT_QUEUE_NAMES.has(batch.queue)) {
      return consumeCloudAgentReportBatch(batch, env);
    }

    logger.warn(`Received message from unexpected queue: ${batch.queue}`);
  },
  async scheduled(
    controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    if (controller.cron === REPORT_RETENTION_CRON) {
      await removeExpiredCloudAgentReportData(env);
      return;
    }
    if (OUTCOME_AGGREGATE_CRONS.has(controller.cron)) {
      await Promise.all([
        reconcilePersonalSessionDeletes(env),
        resumePendingWorktreeDeletions(env),
        (async () => {
          try {
            await runCloudAgentOutcomeCollection(env, new Date(), controller.scheduledTime);
          } finally {
            await runCloudAgentOpenStockCollection(env);
          }
        })(),
      ]);
      return;
    }
    logger.warn('Cloud Agent scheduled handler received an unrecognized cron', {
      cron: controller.cron,
    });
  },
} satisfies ExportedHandler<Env>;

export default instrumentCloudAgentWorker(worker);

export { UserKiloFacade } from './kilo-facade/user-kilo-facade.js';
