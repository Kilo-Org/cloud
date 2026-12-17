import { Hono, type Context } from 'hono';
import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
import {
  isCloudAgentSyncHandle,
  sessionSyncLiveRoleSchema,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { z } from 'zod';
import { clientGeoContext } from '@kilocode/worker-utils/client-geo';

import { authorizeSyncCredential, authorizeUtsAccount, type Principal } from '../auth';
import { clientGeoHashKey } from '../secrets';
import { authorizeCloudAgentPresenceRunner } from '../cloud-agent-upload';
import { getSessionSyncDOStub } from '../dos/SessionSyncDO';
import { getTenantStub } from '../dos/SessionSyncTenantDO';
import { getPresenceStub } from '../dos/SessionPresenceDO';
import { getRelayStub } from '../dos/SessionRelayDO';
import type { Env } from '../env';
import { ERROR_STATUS, errorBody, sessionIDSchema } from '../protocol';
import { rateLimit } from '../rate-limit';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { LIVE_LIMITS, requireWebSocketUpgrade, socketTicket } from './protocol';
import {
  forwardLiveTicket,
  issueCommandTicket,
  mintCloudAgentRunnerTicket,
  mintTicket,
  redeemLiveTicket,
  verifyTicket,
} from './ticket';
import { isUtsTicket } from '@kilocode/worker-uts-auth/ticket';
import { phase } from '../metrics';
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
  return (await rateLimit(c.env.USER_REQUEST_LIMITER, auth.principal.userID)) ?? auth;
}
async function body(c: C, max: number): Promise<unknown> {
  if (!c.req.raw.body) return error('invalid_request', 'A JSON body is required');
  const read = await readBoundedStream(c.req.raw.body as ReadableStream<Uint8Array>, max);
  if (!read.ok) return error('request_too_large', 'The request body is too large', 413);
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes)
    );
  } catch {
    return error('invalid_request', 'The request body is not valid JSON');
  }
}
async function authorizeSession(
  env: Env,
  auth: Principal,
  sessionID: string
): Promise<Response | undefined> {
  const allowed = await phase(
    env,
    'authorizeLive',
    'rpc',
    async () =>
      await getSessionSyncDOStub(env, { tenant: auth.tenant, sessionID }).authorizeLive({
        principal: auth,
        sessionID,
      }),
    auth.tenant.type
  );
  if (!allowed.ok) return json(errorBody(allowed.error), ERROR_STATUS[allowed.error.code]);
  return undefined;
}
async function sessionAuth(c: C) {
  const auth = await liveAuth(c);
  if (auth instanceof Response) return auth;
  const id = sessionIDSchema.safeParse(c.req.param('id'));
  if (!id.success) return error('invalid_request', 'Invalid session ID');
  const denied = await authorizeSession(c.env, auth.principal, id.data);
  return denied ?? { ...auth, sessionID: id.data };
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
  const upgradeRequired = requireWebSocketUpgrade(c.req.raw);
  if (upgradeRequired) return upgradeRequired;
  const token = socketTicket(c.req.raw);
  if (!token) return error('invalid_ticket', 'A valid session ticket is required', 401);
  if (isUtsTicket(token)) {
    const id = sessionIDSchema.safeParse(c.req.param('id'));
    if (!id.success) return error('invalid_request', 'Invalid session ID');
    const role = sessionSyncLiveRoleSchema.safeParse(c.req.query('role'));
    if (!role.success) return error('invalid_request', 'A live role is required');
    const redeemed = await redeemLiveTicket(c.env, token, 'session-relay', role.data, id.data, {
      waitUntil: promise => c.executionCtx.waitUntil(promise),
    });
    if (!redeemed.ok) {
      return redeemed.retryable
        ? error('auth_unavailable', 'Authentication is temporarily unavailable', 503)
        : error('invalid_ticket', 'A valid session ticket is required', 401);
    }
    const ticket = redeemed.ticket;
    const principal = { userID: ticket.userID, tenant: ticket.tenant };
    const denied =
      (await rateLimit(c.env.USER_REQUEST_LIMITER, principal.userID)) ??
      (await authorizeUtsAccount(c.env, principal)) ??
      (await authorizeSession(c.env, principal, id.data));
    if (denied) return denied;
    const forwarded = await forwardLiveTicket(c.req.raw, c.env, ticket, honoExecutionCtx(c));
    return phase(
      c.env,
      'relayConnect',
      'rpc',
      () => getRelayStub(c.env, ticket.tenant, id.data).fetch(forwarded),
      ticket.tenant.type
    );
  }
  const ticket = await verifyTicket(token, c.env, 'session-relay', honoExecutionCtx(c));
  if (!ticket || !ticket.sessionID || ticket.sessionID !== c.req.param('id'))
    return error('invalid_ticket', 'A valid session ticket is required', 401);
  const sessionID = ticket.sessionID;
  return phase(
    c.env,
    'relayConnect',
    'rpc',
    () => getRelayStub(c.env, ticket.tenant, sessionID).fetch(c.req.raw),
    ticket.tenant.type
  );
});

live.post('/sessions/:id/commands', async c => {
  const auth = await sessionAuth(c);
  if (auth instanceof Response) return auth;
  const command = await body(c, LIVE_LIMITS.messageBytes);
  if (command instanceof Response) return command;
  const ticket = await issueCommandTicket(
    c.env,
    auth,
    'session-relay',
    auth.sessionID,
    honoExecutionCtx(c)
  );
  return getRelayStub(c.env, auth.principal.tenant, auth.sessionID).command({
    ticket,
    command,
  });
});

live.get('/sessions/:id/commands/:commandID', async c => {
  const auth = await sessionAuth(c);
  if (auth instanceof Response) return auth;
  const commandID = z.string().min(1).max(256).safeParse(c.req.param('commandID'));
  if (!commandID.success) return error('invalid_request', 'Invalid command ID');
  const ticket = await issueCommandTicket(
    c.env,
    auth,
    'session-relay',
    auth.sessionID,
    honoExecutionCtx(c)
  );
  return getRelayStub(c.env, auth.principal.tenant, auth.sessionID).commandStatus({
    ticket,
    commandID: commandID.data,
  });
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
    const denied = await rateLimit(c.env.USER_REQUEST_LIMITER, runner.principal.userID);
    if (denied) {
      // The limiter already decided: schedule the line instead of waiting for a cold bundle.
      const ctx = honoExecutionCtx(c);
      const log = (async () => {
        console.warn({
          event: 'cloud_agent_presence_runner_denied',
          code: 'rate_limited',
          status: 429,
          ...(await clientGeoContext(c.req.raw, { hashKey: await clientGeoHashKey(c.env) })),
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
  const upgradeRequired = requireWebSocketUpgrade(c.req.raw);
  if (upgradeRequired) return upgradeRequired;
  const token = socketTicket(c.req.raw);
  if (!token) return error('invalid_ticket', 'A valid presence ticket is required', 401);
  if (isUtsTicket(token)) {
    const role = sessionSyncLiveRoleSchema.safeParse(c.req.query('role'));
    if (!role.success) return error('invalid_request', 'A presence role is required');
    const redeemed = await redeemLiveTicket(
      c.env,
      token,
      'session-presence',
      role.data,
      undefined,
      {
        waitUntil: promise => c.executionCtx.waitUntil(promise),
      }
    );
    if (!redeemed.ok) {
      return redeemed.retryable
        ? error('auth_unavailable', 'Authentication is temporarily unavailable', 503)
        : error('invalid_ticket', 'A valid presence ticket is required', 401);
    }
    const ticket = redeemed.ticket;
    const denied =
      (await rateLimit(c.env.USER_REQUEST_LIMITER, ticket.userID)) ??
      (await authorizeUtsAccount(c.env, ticket));
    if (denied) return denied;
    const forwarded = await forwardLiveTicket(c.req.raw, c.env, ticket, honoExecutionCtx(c));
    return phase(
      c.env,
      'presenceConnect',
      'rpc',
      () => getPresenceStub(c.env, ticket.userID).fetch(forwarded),
      ticket.tenant.type
    );
  }
  const ticket = await verifyTicket(token, c.env, 'session-presence', honoExecutionCtx(c));
  if (!ticket) return error('invalid_ticket', 'A valid presence ticket is required', 401);
  return phase(
    c.env,
    'presenceConnect',
    'rpc',
    () => getPresenceStub(c.env, ticket.userID).fetch(c.req.raw),
    ticket.tenant.type
  );
});

live.post('/presence/instances/:instanceID/commands', async c => {
  const auth = await liveAuth(c);
  if (auth instanceof Response) return auth;
  const instanceID = z.string().min(1).max(128).safeParse(c.req.param('instanceID'));
  if (!instanceID.success) return error('invalid_request', 'Invalid instance ID');
  const input = await body(c, LIVE_LIMITS.messageBytes);
  if (input instanceof Response) return input;
  const parsed = z
    .strictObject({
      channel: z.literal('commands').optional(),
      instanceID: z.string().optional(),
      commandID: z.string().min(1).max(256),
      type: z.string().min(1).max(256),
      body: z.unknown().optional(),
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
    return await getPresenceStub(c.env, auth.principal.userID).command({
      ticket,
      command: { ...parsed.data, channel: 'commands', instanceID: instanceID.data },
    });
  } catch {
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

const cursorSchema = z.strictObject({
  createdAt: z.number().int().nonnegative(),
  target: z.string().max(2048),
});
live.get('/sessions', async c => {
  const credential = await liveAuth(c);
  if (credential instanceof Response) return credential;
  const auth = credential.principal;
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .safeParse(c.req.query('limit') ?? 50);
  if (!limit.success) return error('invalid_request', 'Limit must be between 1 and 100');
  let before: z.infer<typeof cursorSchema> | undefined;
  const cursor = c.req.query('cursor');
  if (cursor !== undefined) {
    if (cursor.length > 4096) return error('invalid_request', 'Invalid session cursor');
    try {
      before = cursorSchema.parse(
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
  const [listed, presence] = await Promise.allSettled([
    getTenantStub(c.env, { type: 'user', id: auth.userID }).listCreatedSessions({
      limit: limit.data,
      before,
    }),
    getPresenceStub(c.env, auth.userID).list(),
  ]);
  if (listed.status === 'rejected') throw listed.reason;
  const result = listed.value;
  if (!result.ok) return json(errorBody(result.error), ERROR_STATUS[result.error.code]);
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
