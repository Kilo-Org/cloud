import {
  STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_SESSION_SYNC_SUMMARIES_READ,
} from '@kilocode/sts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import {
  hostedDeleteRequestSchema,
  hostedLeaseAdvanceRequestSchema,
  hostedMetadataRequestSchema,
  hostedPrecreateRequestSchema,
  sessionListRequestSchema,
  sessionLookupRequestSchema,
  sessionSummariesRequestSchema,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { Hono, type Context } from 'hono';

import { jsonResponse } from './metrics';
import {
  ERROR_STATUS,
  errorBody,
  fail,
  ok,
  sessionIDSchema,
  userIDSchema,
  type Result,
  type SyncError,
} from './protocol';

import { getSessionSyncDOStub } from './dos/SessionSyncDO';
import { getTenantStub } from './dos/SessionSyncTenantDO';
import type { Env } from './env';

export const internal = new Hono<{ Bindings: Env }>();
type InternalContext = Context<{ Bindings: Env }>;

/** A hosted lifecycle request body carries no credential; STS admitted the caller. */
const MAX_BODY_BYTES = 64 * 1024;

/** `POST /internal/users/:userID/erase`, sent only by the web app's account deletion. */
const USER_ERASE_ROUTE: InternalRouteContract = {
  label: 'user_erase',
  scope: STS_SESSION_SYNC_INTERNAL_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * The Cloud Agent control plane alone owns hosted session creation, producer replacement, metadata
 * and deletion. The web app has no hosted lifecycle authority, so the scope admits one workload.
 */
const HOSTED_LIFECYCLE_ROUTE: InternalRouteContract = {
  label: 'session_sync_hosted_lifecycle',
  scope: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
  workloads: ['cloud-agent-next'],
  legacyHeader: 'X-Internal-Secret',
};

/** The web app and the Cloud Agent control plane read the same compact summary index. */
const SUMMARIES_ROUTE: InternalRouteContract = {
  label: 'session_sync_summaries',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web', 'cloud-agent-next'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * The internal routes are their own protected resource, `<origin>/internal`: the origin root's
 * metadata names the UTS user resource (src/auth.ts).
 */
export const internalReceiver = createInternalServiceReceiver({
  receiver: 'session-sync',
  audience: STS_SESSION_SYNC_INTERNAL_CALL.audience,
  routes: [USER_ERASE_ROUTE, HOSTED_LIFECYCLE_ROUTE, SUMMARIES_ROUTE],
  resourcePath: '/internal',
});

function failure(error: SyncError): Response {
  const response = jsonResponse(errorBody(error), {
    status: ERROR_STATUS[error.code],
    headers: { 'cache-control': 'no-store' },
  });
  if (error.code === 'tenant_unavailable') response.headers.set('Retry-After', '60');
  if (error.code === 'service_overloaded') response.headers.set('Retry-After', '3');
  return response;
}

function respond<T>(result: Result<T>): Response {
  return result.ok
    ? jsonResponse(result.value, { status: 200, headers: { 'cache-control': 'no-store' } })
    : failure(result.error);
}

/** Reads a bounded JSON body; an unreadable or oversized body is a typed refusal. */
async function readJson(request: Request): Promise<Result<unknown>> {
  if (!request.body) return fail('invalid_request', 'A JSON body is required');
  const read = await readBoundedStream(request.body as ReadableStream<Uint8Array>, MAX_BODY_BYTES);
  if (!read.ok) return fail('request_too_large', `The body exceeds ${MAX_BODY_BYTES} bytes`);
  try {
    return ok(
      JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes))
    );
  } catch {
    return fail('invalid_request', 'The body is not valid JSON');
  }
}

function sessionParam(id: string | undefined): Result<string> {
  const parsed = sessionIDSchema.safeParse(id);
  return parsed.success ? ok(parsed.data) : fail('invalid_request', 'Invalid session ID');
}

function userParam(id: string | undefined): Result<string> {
  const parsed = userIDSchema.safeParse(id);
  return parsed.success ? ok(parsed.data) : fail('invalid_request', 'Invalid user ID');
}

async function admitLifecycle(c: InternalContext) {
  return internalReceiver.admitSts(c.req.raw, c.env, HOSTED_LIFECYCLE_ROUTE, {
    waitUntil: promise => c.executionCtx.waitUntil(promise),
  });
}

async function admitSummaries(c: InternalContext) {
  return internalReceiver.admitSts(c.req.raw, c.env, SUMMARIES_ROUTE, {
    waitUntil: promise => c.executionCtx.waitUntil(promise),
  });
}

internal.post('/users/:userID/erase', async c => {
  const refusal = await internalReceiver.admitSts(c.req.raw, c.env, USER_ERASE_ROUTE, {
    waitUntil: promise => c.executionCtx.waitUntil(promise),
  });
  if (refusal !== null) return refusal;
  const userID = userParam(c.req.param('userID'));
  if (!userID.ok) return failure(userID.error);
  const result = await getTenantStub(c.env, { type: 'user', id: userID.value }).eraseUser({
    userID: userID.value,
  });
  return result.ok ? c.json({ accepted: true }, 202) : c.json({ error: result.error.code }, 503);
});

internal.post('/sessions/:id/precreate', async c => {
  const refusal = await admitLifecycle(c);
  if (refusal !== null) return refusal;
  const sessionID = sessionParam(c.req.param('id'));
  if (!sessionID.ok) return failure(sessionID.error);
  const body = await readJson(c.req.raw);
  if (!body.ok) return failure(body.error);
  const request = hostedPrecreateRequestSchema.safeParse(body.value);
  if (!request.success)
    return failure({ code: 'invalid_request', message: 'Invalid precreate body' });
  const result = await getSessionSyncDOStub(c.env, {
    tenant: request.data.principal.tenant,
    sessionID: sessionID.value,
  }).precreateHostedSession({ sessionID: sessionID.value, request: request.data });
  return respond(result);
});

internal.post('/sessions/:id/advance-lease', async c => {
  const refusal = await admitLifecycle(c);
  if (refusal !== null) return refusal;
  const sessionID = sessionParam(c.req.param('id'));
  if (!sessionID.ok) return failure(sessionID.error);
  const body = await readJson(c.req.raw);
  if (!body.ok) return failure(body.error);
  const request = hostedLeaseAdvanceRequestSchema.safeParse(body.value);
  if (!request.success)
    return failure({ code: 'invalid_request', message: 'Invalid lease transition body' });
  const result = await getSessionSyncDOStub(c.env, {
    tenant: request.data.principal.tenant,
    sessionID: sessionID.value,
  }).advanceProducerLease({ sessionID: sessionID.value, request: request.data });
  return respond(result);
});

internal.patch('/sessions/:id/metadata', async c => {
  const refusal = await admitLifecycle(c);
  if (refusal !== null) return refusal;
  const sessionID = sessionParam(c.req.param('id'));
  if (!sessionID.ok) return failure(sessionID.error);
  const body = await readJson(c.req.raw);
  if (!body.ok) return failure(body.error);
  const request = hostedMetadataRequestSchema.safeParse(body.value);
  if (!request.success)
    return failure({ code: 'invalid_request', message: 'Invalid metadata body' });
  const result = await getSessionSyncDOStub(c.env, {
    tenant: request.data.principal.tenant,
    sessionID: sessionID.value,
  }).updateHostedMetadata({ sessionID: sessionID.value, request: request.data });
  return respond(result);
});

internal.delete('/sessions/:id', async c => {
  const refusal = await admitLifecycle(c);
  if (refusal !== null) return refusal;
  const sessionID = sessionParam(c.req.param('id'));
  if (!sessionID.ok) return failure(sessionID.error);
  const body = await readJson(c.req.raw);
  if (!body.ok) return failure(body.error);
  const request = hostedDeleteRequestSchema.safeParse(body.value);
  if (!request.success) return failure({ code: 'invalid_request', message: 'Invalid delete body' });
  const result = await getSessionSyncDOStub(c.env, {
    tenant: request.data.principal.tenant,
    sessionID: sessionID.value,
  }).deleteHostedSession({ sessionID: sessionID.value, request: request.data });
  return respond(result);
});

internal.post('/users/:userID/sessions/summaries', async c => {
  const refusal = await admitSummaries(c);
  if (refusal !== null) return refusal;
  const userID = userParam(c.req.param('userID'));
  if (!userID.ok) return failure(userID.error);
  const body = await readJson(c.req.raw);
  if (!body.ok) return failure(body.error);
  const request = sessionSummariesRequestSchema.safeParse(body.value);
  if (!request.success)
    return failure({ code: 'invalid_request', message: 'Invalid summary lookup body' });
  const result = await getTenantStub(c.env, { type: 'user', id: userID.value }).getSessionSummaries(
    { tenant: request.data.tenant, sessionIds: request.data.sessionIds }
  );
  return respond(result);
});

internal.post('/users/:userID/sessions/list', async c => {
  const refusal = await admitSummaries(c);
  if (refusal !== null) return refusal;
  const userID = userParam(c.req.param('userID'));
  if (!userID.ok) return failure(userID.error);
  const body = await readJson(c.req.raw);
  if (!body.ok) return failure(body.error);
  const request = sessionListRequestSchema.safeParse(body.value);
  if (!request.success) return failure({ code: 'invalid_request', message: 'Invalid list body' });
  const result = await getTenantStub(c.env, {
    type: 'user',
    id: userID.value,
  }).listSessionSummaries({
    tenant: request.data.tenant,
    ...(request.data.activeOrRecentSince === undefined
      ? {}
      : { activeOrRecentSince: request.data.activeOrRecentSince }),
    ...(request.data.search === undefined ? {} : { search: request.data.search }),
    ...(request.data.createdOnPlatform === undefined
      ? {}
      : { createdOnPlatform: request.data.createdOnPlatform }),
    ...(request.data.cloudAgentOnly === undefined
      ? {}
      : { cloudAgentOnly: request.data.cloudAgentOnly }),
    ...(request.data.cursor === undefined ? {} : { cursor: request.data.cursor }),
    ...(request.data.limit === undefined ? {} : { limit: request.data.limit }),
  });
  return respond(result);
});

internal.post('/users/:userID/sessions/lookup', async c => {
  const refusal = await admitSummaries(c);
  if (refusal !== null) return refusal;
  const userID = userParam(c.req.param('userID'));
  if (!userID.ok) return failure(userID.error);
  const body = await readJson(c.req.raw);
  if (!body.ok) return failure(body.error);
  const request = sessionLookupRequestSchema.safeParse(body.value);
  if (!request.success) return failure({ code: 'invalid_request', message: 'Invalid lookup body' });
  const result = await getTenantStub(c.env, { type: 'user', id: userID.value }).lookupSession({
    ...(request.data.sessionID === undefined ? {} : { sessionID: request.data.sessionID }),
    ...(request.data.cloudAgentSessionId === undefined
      ? {}
      : { cloudAgentSessionId: request.data.cloudAgentSessionId }),
  });
  return respond(result);
});
