import { Hono, type Context } from 'hono';
import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import {
  isCloudAgentSyncHandle,
  sessionSyncLiveRoleSchema,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { z } from 'zod';
import { clientGeoContext } from '@kilocode/worker-utils/client-geo';

import { authorizeSyncCredential, type Principal } from '../auth';
import { clientGeoHashKey } from '../secrets';
import { authorizeCloudAgentPresenceRunner } from '../cloud-agent-upload';
import { getSessionSyncDOStub } from '../dos/SessionSyncDO';
import { getTenantStub } from '../dos/SessionSyncTenantDO';
import { getPresenceStub } from '../dos/SessionPresenceDO';
import { getRelayStub } from '../dos/SessionRelayDO';
import type { Env } from '../env';
import {
  getLiveAuthLease,
  invalidateLiveAuthLease,
  rememberLiveAuthLease,
  type LiveAuthLease,
} from './auth-lease';
import { failureResponse } from '../http-error';
import { failureCause, isRetryableDurableObjectFailure } from '../overload';
import {
  CREATED_SESSION_LIST_LIMIT_DEFAULT as DEFAULT_LIMIT,
  createdSessionCursorSchema,
  createdSessionLimitSchema,
  liveCommandIDSchema,
  liveCommandSchema,
  liveInstanceIDSchema,
  sessionIDSchema,
} from '../protocol';
import { rateLimit } from '../rate-limit';
import { readRequestJson } from '../request-body';
import { LIVE_LIMITS } from './protocol';
import {
  authorizeSocketTicket,
  issueCommandTicket,
  mintCloudAgentRunnerTicket,
  mintTicket,
} from './ticket';
import { phase, requestMetrics } from '../metrics';
import {
  parseTraceContext,
  rpcTraceMetadata,
  sanitizeTraceRequest,
  traceLogFields,
  type RpcTraceMetadata,
} from '../trace';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';

type C = Context<{ Bindings: Env }>;
export const live = new Hono<{ Bindings: Env }>();

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
function error(code: string, message: string, status = 400): Response {
  return json({ error: { code, message } }, status);
}
async function liveAuth(c: C) {
  const auth = await authorizeSyncCredential(c.req.raw, c.env, honoExecutionCtx(c));
  if (auth instanceof Response) return auth;
  const metrics = requestMetrics(c.req.raw);
  if (metrics) metrics.tenant = auth.principal.tenant.type;
  return (await rateLimit(c.env.USER_REQUEST_LIMITER, auth.principal.userID)) ?? auth;
}
async function body(c: C, max: number): Promise<unknown> {
  const read = await readRequestJson(c.req.raw, max);
  if (read.ok) return read.value;
  if (read.error.code === 'request_too_large')
    return error('request_too_large', 'The request body is too large', 413);
  return failureResponse(read.error);
}
async function authorizeSession(
  env: Env,
  auth: Principal,
  sessionID: string,
  metadata: RpcTraceMetadata | undefined
): Promise<Response | undefined> {
  const allowed = await phase(
    env,
    'authorizeLive',
    'rpc',
    async () =>
      await getSessionSyncDOStub(env, { tenant: auth.tenant, sessionID }).authorizeLive(
        {
          principal: auth,
          sessionID,
        },
        metadata
      ),
    auth.tenant.type
  );
  if (!allowed.ok) return failureResponse(allowed.error);
  return undefined;
}
async function revalidateSession(
  env: Env,
  auth: Principal,
  sessionID: string,
  metadata: RpcTraceMetadata | undefined
): Promise<Response | undefined> {
  const allowed = await phase(
    env,
    'revalidateLive',
    'rpc',
    async () =>
      await getSessionSyncDOStub(env, { tenant: auth.tenant, sessionID }).revalidateLive(
        {
          principal: auth,
          sessionID,
        },
        metadata
      ),
    auth.tenant.type
  );
  if (!allowed.ok) return failureResponse(allowed.error);
  return undefined;
}
async function sessionAuth(c: C) {
  const auth = await liveAuth(c);
  if (auth instanceof Response) return auth;
  const id = sessionIDSchema.safeParse(c.req.param('id'));
  if (!id.success) return error('invalid_request', 'Invalid session ID');
  const denied = await authorizeSession(
    c.env,
    auth.principal,
    id.data,
    rpcTraceMetadata(parseTraceContext(c.req.raw.headers))
  );
  return denied ?? { ...auth, sessionID: id.data };
}
async function commandSessionAuth(c: C) {
  const auth = await liveAuth(c);
  if (auth instanceof Response) return auth;
  const id = sessionIDSchema.safeParse(c.req.param('id'));
  if (!id.success) return error('invalid_request', 'Invalid session ID');
  const sessionID = id.data;
  const metadata = rpcTraceMetadata(parseTraceContext(c.req.raw.headers));
  const lease = getLiveAuthLease(c.env, { principal: auth.principal, sessionID });
  if (lease) {
    // The route cache is isolate-local, so a Durable Object cannot invalidate it. Recheck the
    // session's liveness/tombstone state through the read-only revalidation RPC instead of the
    // admission-queued activation path used to mint the lease.
    const denied = await revalidateSession(c.env, auth.principal, sessionID, metadata);
    if (denied) {
      invalidateLiveAuthLease(c.env, {
        tenant: auth.principal.tenant,
        sessionID,
        userID: auth.principal.userID,
      });
      return denied;
    }
    return { ...auth, sessionID, liveLease: lease };
  }
  const denied = await authorizeSession(c.env, auth.principal, sessionID, metadata);
  if (denied) return denied;
  rememberLiveAuthLease(c.env, {
    principal: auth.principal,
    sessionID,
    credentialExpiresAt: auth.expiresAt,
  });
  return { ...auth, sessionID, liveLease: undefined as LiveAuthLease | undefined };
}
function invalidateOnRelayRejection(
  env: Env,
  principal: Principal,
  sessionID: string,
  response: Response
): Response {
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    invalidateLiveAuthLease(env, { tenant: principal.tenant, sessionID, userID: principal.userID });
  }
  return response;
}

live.post('/sessions/:id/live-ticket', async c => {
  const auth = await sessionAuth(c);
  if (auth instanceof Response) return auth;
  const input = await body(c, 1024);
  if (input instanceof Response) return input;
  const parsed = z.strictObject({ role: sessionSyncLiveRoleSchema }).safeParse(input);
  if (!parsed.success) return error('invalid_request', 'A live role is required');
  return json(
    await mintTicket(
      c.req.raw,
      c.env,
      auth.principal,
      'session-relay',
      parsed.data.role,
      auth.sessionID,
      honoExecutionCtx(c)
    )
  );
});

live.get('/sessions/:id/live', async c => {
  const authorized = await authorizeSocketTicket(c.req.raw, c.env, {
    audience: 'session-relay',
    invalidMessage: 'A valid session ticket is required',
    scope: () => {
      const id = sessionIDSchema.safeParse(c.req.param('id'));
      if (!id.success) return error('invalid_request', 'Invalid session ID');
      const role = sessionSyncLiveRoleSchema.safeParse(c.req.query('role'));
      if (!role.success) return error('invalid_request', 'A live role is required');
      return { role: role.data, sessionID: id.data };
    },
    legacySessionID: c.req.param('id'),
    authorize: ticket =>
      authorizeSession(
        c.env,
        { userID: ticket.userID, tenant: ticket.tenant },
        ticket.sessionID as string,
        rpcTraceMetadata(parseTraceContext(c.req.raw.headers))
      ),
    ctx: honoExecutionCtx(c),
  });
  if (authorized instanceof Response) return authorized;
  const { ticket, request } = authorized;
  return phase(
    c.env,
    'relayConnect',
    'rpc',
    () =>
      getRelayStub(c.env, ticket.tenant, ticket.sessionID as string).fetch(
        sanitizeTraceRequest(request)
      ),
    ticket.tenant.type
  );
});

live.post('/sessions/:id/commands', async c => {
  const auth = await commandSessionAuth(c);
  if (auth instanceof Response) return auth;
  const command = await body(c, LIVE_LIMITS.messageBytes);
  if (command instanceof Response) return command;
  const metadata = rpcTraceMetadata(parseTraceContext(c.req.raw.headers));
  const relay = getRelayStub(c.env, auth.principal.tenant, auth.sessionID);
  const liveLease =
    auth.liveLease && auth.liveLease.expiresAt > Date.now() ? auth.liveLease : undefined;
  if (liveLease) {
    const response = await relay.command({ lease: liveLease, command }, metadata);
    return invalidateOnRelayRejection(c.env, auth.principal, auth.sessionID, response);
  }
  const ticket = await issueCommandTicket(
    c.env,
    auth,
    'session-relay',
    auth.sessionID,
    honoExecutionCtx(c)
  );
  const response = await relay.command({ ticket, command }, metadata);
  return invalidateOnRelayRejection(c.env, auth.principal, auth.sessionID, response);
});

live.get('/sessions/:id/commands/:commandID', async c => {
  const auth = await commandSessionAuth(c);
  if (auth instanceof Response) return auth;
  const commandID = liveCommandIDSchema.safeParse(c.req.param('commandID'));
  if (!commandID.success) return error('invalid_request', 'Invalid command ID');
  const metadata = rpcTraceMetadata(parseTraceContext(c.req.raw.headers));
  const relay = getRelayStub(c.env, auth.principal.tenant, auth.sessionID);
  const liveLease =
    auth.liveLease && auth.liveLease.expiresAt > Date.now() ? auth.liveLease : undefined;
  if (liveLease) {
    const response = await relay.commandStatus(
      { lease: liveLease, commandID: commandID.data },
      metadata
    );
    return invalidateOnRelayRejection(c.env, auth.principal, auth.sessionID, response);
  }
  const ticket = await issueCommandTicket(
    c.env,
    auth,
    'session-relay',
    auth.sessionID,
    honoExecutionCtx(c)
  );
  const response = await relay.commandStatus({ ticket, commandID: commandID.data }, metadata);
  return invalidateOnRelayRejection(c.env, auth.principal, auth.sessionID, response);
});

live.post('/presence/ticket', async c => {
  // Consume the proxied request stream before returning an authorization rejection.
  const input = await body(c, 1024);
  const parsed = z.strictObject({ role: sessionSyncLiveRoleSchema }).safeParse(input);
  const token = extractBearerToken(c.req.raw.headers.get('authorization'));
  if (token && isCloudAgentSyncHandle(token)) {
    if (input instanceof Response) return input;
    if (!parsed.success)
      return error('invalid_request', 'A presence viewer, runner, or controller role is required');
    const runner = await authorizeCloudAgentPresenceRunner(
      c.req.raw,
      c.env,
      token,
      parsed.data.role,
      honoExecutionCtx(c)
    );
    if (runner instanceof Response) return runner;
    const metrics = requestMetrics(c.req.raw);
    if (metrics) metrics.tenant = runner.principal.tenant.type;
    const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, runner.principal.userID);
    if (denied) {
      // The limiter already decided: schedule the line instead of waiting for a cold bundle.
      const ctx = honoExecutionCtx(c);
      const log = (async () => {
        console.warn({
          event: 'cloud_agent_presence_runner_denied',
          code: denied.status === 429 ? 'rate_limited' : 'service_overloaded',
          status: denied.status,
          ...(await clientGeoContext(c.req.raw, { hashKey: await clientGeoHashKey(c.env) })),
          ...traceLogFields(parseTraceContext(c.req.raw.headers)),
        });
      })();
      if (ctx !== undefined) ctx.waitUntil(log);
      else void log;
      return denied;
    }
    return json(await mintCloudAgentRunnerTicket(c.env, runner, honoExecutionCtx(c)));
  }
  const auth = await liveAuth(c);
  if (auth instanceof Response) return auth;
  if (input instanceof Response) return input;
  if (!parsed.success)
    return error('invalid_request', 'A presence viewer, runner, or controller role is required');
  return json(
    await mintTicket(
      c.req.raw,
      c.env,
      auth.principal,
      'session-presence',
      parsed.data.role,
      undefined,
      honoExecutionCtx(c)
    )
  );
});

live.get('/presence', async c => {
  const authorized = await authorizeSocketTicket(c.req.raw, c.env, {
    audience: 'session-presence',
    invalidMessage: 'A valid presence ticket is required',
    scope: () => {
      const role = sessionSyncLiveRoleSchema.safeParse(c.req.query('role'));
      if (!role.success) return error('invalid_request', 'A presence role is required');
      return { role: role.data };
    },
    ctx: honoExecutionCtx(c),
  });
  if (authorized instanceof Response) return authorized;
  const { ticket, request } = authorized;
  return phase(
    c.env,
    'presenceConnect',
    'rpc',
    () => getPresenceStub(c.env, ticket.userID).fetch(sanitizeTraceRequest(request)),
    ticket.tenant.type
  );
});

live.post('/presence/instances/:instanceID/commands', async c => {
  const auth = await liveAuth(c);
  if (auth instanceof Response) return auth;
  const instanceID = liveInstanceIDSchema.safeParse(c.req.param('instanceID'));
  if (!instanceID.success) return error('invalid_request', 'Invalid instance ID');
  const input = await body(c, LIVE_LIMITS.messageBytes);
  if (input instanceof Response) return input;
  const parsed = liveCommandSchema
    .extend({
      channel: z.literal('commands').optional(),
      instanceID: liveInstanceIDSchema.optional(),
    })
    .safeParse(input);
  if (
    !parsed.success ||
    (parsed.data.instanceID !== undefined && parsed.data.instanceID !== instanceID.data)
  ) {
    return error('invalid_request', 'Invalid instance command');
  }
  const ticket = await issueCommandTicket(
    c.env,
    auth,
    'session-presence',
    undefined,
    honoExecutionCtx(c)
  );
  try {
    return await phase(
      c.env,
      'presenceCommand',
      'rpc',
      () =>
        getPresenceStub(c.env, auth.principal.userID).command(
          {
            ticket,
            command: { ...parsed.data, channel: 'commands', instanceID: instanceID.data },
          },
          rpcTraceMetadata(parseTraceContext(c.req.raw.headers))
        ),
      auth.principal.tenant.type
    );
  } catch (err) {
    console.warn({
      event: 'session_sync_presence_command_failed',
      operation: 'presenceCommand',
      stage: 'rpc',
      tenant: auth.principal.tenant.type,
      cause: failureCause(err),
      errorClass: err instanceof Error ? err.name : typeof err,
      retryable: isRetryableDurableObjectFailure(err),
      ...traceLogFields(parseTraceContext(c.req.raw.headers)),
    });
    return json(
      {
        commandID: parsed.data.commandID,
        instanceID: instanceID.data,
        status: 'unknown',
        outcome: 'unknown',
      },
      202
    );
  }
});

live.get('/sessions', async c => {
  const credential = await liveAuth(c);
  if (credential instanceof Response) return credential;
  const auth = credential.principal;
  const limit = createdSessionLimitSchema.safeParse(Number(c.req.query('limit') ?? DEFAULT_LIMIT));
  if (!limit.success) return error('invalid_request', 'Limit must be between 1 and 100');
  let before: z.infer<typeof createdSessionCursorSchema> | undefined;
  const cursor = c.req.query('cursor');
  if (cursor !== undefined) {
    if (cursor.length > 4096) return error('invalid_request', 'Invalid session cursor');
    try {
      before = createdSessionCursorSchema.parse(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            base64urlToBytes(cursor)
          )
        )
      );
    } catch {
      return error('invalid_request', 'Invalid session cursor');
    }
  }
  const metadata = rpcTraceMetadata(parseTraceContext(c.req.raw.headers));
  const [listed, presence] = await Promise.allSettled([
    getTenantStub(c.env, { type: 'user', id: auth.userID }).listCreatedSessions(
      {
        tenant: auth.tenant,
        limit: limit.data,
        before,
      },
      metadata
    ),
    getPresenceStub(c.env, auth.userID).list(auth.tenant, metadata),
  ]);
  if (listed.status === 'rejected') throw listed.reason;
  const result = listed.value;
  if (!result.ok) return failureResponse(result.error);
  if (presence.status === 'rejected') throw presence.reason;
  const instances = presence.value;
  return json({
    version: 1,
    items: result.value.items.map(item => ({
      ...item,
      live: instances.some(
        instance =>
          instance.online &&
          instance.tenant.type === item.tenant.type &&
          instance.tenant.id === item.tenant.id &&
          instance.advertisement.sessions.includes(item.sessionID)
      ),
    })),
    cursor: result.value.next
      ? bytesToBase64url(new TextEncoder().encode(JSON.stringify(result.value.next)))
      : null,
  });
});
