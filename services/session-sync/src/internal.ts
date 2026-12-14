import { getWorkerDb } from '@kilocode/db/client';
import {
  STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE,
  STS_SESSION_SYNC_INTERNAL_CALL,
  STS_SESSION_SYNC_SUMMARIES_READ,
  STS_SESSION_SYNC_TRANSCRIPT_READ,
} from '@kilocode/sts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { organizationAccessQuery } from '@kilocode/worker-utils/organization-membership';
import {
  hostedDeleteRequestSchema,
  hostedLeaseAdvanceRequestSchema,
  hostedMetadataRequestSchema,
  hostedPrecreateRequestSchema,
  sessionListRequestSchema,
  sessionLookupRequestSchema,
  sessionSummariesRequestSchema,
  SESSION_SYNC_INTERNAL_BODY_BYTES,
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
  type Tenant,
} from './protocol';

import { getSessionSyncDOStub } from './dos/SessionSyncDO';
import { getTenantStub } from './dos/SessionSyncTenantDO';
import type { Env } from './env';

/** The stable route template a refusal records; never the raw path, IDs or payload. */
type InternalRouteLabel =
  | 'user_erase'
  | 'precreate'
  | 'advance_lease'
  | 'metadata'
  | 'delete'
  | 'summaries'
  | 'list'
  | 'lookup';

/** `POST /internal/users/:userID/erase`, sent only by the web app's account deletion. */
const USER_ERASE_ROUTE: InternalRouteContract = {
  label: 'user_erase',
  scope: STS_SESSION_SYNC_INTERNAL_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * The Cloud Agent control plane owns hosted session creation, producer replacement and metadata.
 * The session-ingest Worker sends the deletion of a session it deletes through the durable
 * worktree-deletion journal and the user rename of a chat; it never creates or advances a hosted
 * session. The web app has no hosted lifecycle authority, so the scope admits two workloads.
 */
const HOSTED_LIFECYCLE_ROUTE: InternalRouteContract = {
  label: 'session_sync_hosted_lifecycle',
  scope: STS_SESSION_SYNC_HOSTED_LIFECYCLE_WRITE.scope,
  workloads: ['cloud-agent-next', 'session-ingest'],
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
 * The single-session lookup the session-ingest Worker uses to capture a frozen share's title and
 * to show a live share's current title. It is the only summaries-scope route it may call: the
 * tenant list stays closed to it, so it names no tenant on the wire.
 */
const LOOKUP_ROUTE: InternalRouteContract = {
  label: 'session_sync_lookup',
  scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
  workloads: ['web', 'cloud-agent-next', 'session-ingest'],
  legacyHeader: 'X-Internal-Secret',
};

/**
 * Session Ingest's public-share transcript reads (`GET /v1/sessions/:id[/entities|/blobs/:hash]`,
 * admitted in `src/auth.ts` beside its claims check). It rides on this receiver's STS verifier
 * and metadata, not on an `/internal` route: the route table records its scope and its one
 * workload, and `authorizeTranscript` runs the claims bounds after `admitSts` returns.
 */
export const SESSION_TRANSCRIPT_ROUTE: InternalRouteContract = {
  label: 'session_sync_transcript',
  scope: STS_SESSION_SYNC_TRANSCRIPT_READ.scope,
  workloads: ['session-ingest'],
};

/**
 * The internal routes are their own protected resource, `<origin>/internal`: the origin root's
 * metadata names the UTS user resource (src/auth.ts).
 */
export const internalReceiver = createInternalServiceReceiver({
  receiver: 'session-sync',
  audience: STS_SESSION_SYNC_INTERNAL_CALL.audience,
  routes: [
    USER_ERASE_ROUTE,
    HOSTED_LIFECYCLE_ROUTE,
    SUMMARIES_ROUTE,
    LOOKUP_ROUTE,
    SESSION_TRANSCRIPT_ROUTE,
  ],
  resourcePath: '/internal',
});

/**
 * The live organization check every internal route applies after STS admits the workload. Postgres
 * stays the authority on current membership; a tenant-scoped read or mutation never trusts a
 * service-supplied organization claim alone.
 */
export type OrganizationAccessCheck = (
  env: Pick<Env, 'HYPERDRIVE'>,
  input: { userID: string; organizationID: string }
) => Promise<boolean>;

export async function liveOrganizationAccess(
  env: Pick<Env, 'HYPERDRIVE'>,
  input: { userID: string; organizationID: string }
): Promise<boolean> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const rows = await organizationAccessQuery(db, {
    kiloUserId: input.userID,
    organizationId: input.organizationID,
  });
  return rows.length > 0;
}

function failure(error: SyncError): Response {
  const response = jsonResponse(errorBody(error), {
    status: ERROR_STATUS[error.code],
    headers: { 'cache-control': 'no-store' },
  });
  if (error.code === 'tenant_unavailable') response.headers.set('Retry-After', '60');
  if (error.code === 'service_overloaded') response.headers.set('Retry-After', '3');
  return response;
}

/** Reads a bounded JSON body; an unreadable or oversized body is a typed refusal. */
async function readJson(request: Request): Promise<Result<unknown>> {
  if (!request.body) return fail('invalid_request', 'A JSON body is required');
  const read = await readBoundedStream(
    request.body as ReadableStream<Uint8Array>,
    SESSION_SYNC_INTERNAL_BODY_BYTES
  );
  if (!read.ok)
    return fail('request_too_large', `The body exceeds ${SESSION_SYNC_INTERNAL_BODY_BYTES} bytes`);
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

/**
 * One Hono app over the internal contracts. Tests pass their own organization check, so the live
 * Postgres dependency stays outside the Workers pool.
 */
export function createInternalRoutes(
  organizationAccess: OrganizationAccessCheck = liveOrganizationAccess
): Hono<{ Bindings: Env }> {
  type C = Context<{ Bindings: Env }>;
  const routes = new Hono<{ Bindings: Env }>();

  /** Every refusal records one structured line: route template and stable code only. */
  const refuse = (label: InternalRouteLabel, error: SyncError): Response => {
    console.warn(
      JSON.stringify({
        event: 'session_sync_internal_refused',
        route: label,
        code: error.code,
      })
    );
    return failure(error);
  };

  const respond = <T>(label: InternalRouteLabel, result: Result<T>): Response =>
    result.ok
      ? jsonResponse(result.value, { status: 200, headers: { 'cache-control': 'no-store' } })
      : refuse(label, result.error);

  /** `true` admits, `false` denies, `null` means the membership query is unavailable. */
  const accessAllowed = async (c: C, userID: string, tenant: Tenant): Promise<boolean | null> => {
    if (tenant.type === 'user') return true;
    try {
      return await organizationAccess(c.env, { userID, organizationID: tenant.id });
    } catch {
      return null;
    }
  };

  /**
   * A personal tenant needs no membership proof. An organization tenant must still have a live
   * membership row for the named user, checked after STS admission on every route.
   */
  const accessRefusal = async (
    label: InternalRouteLabel,
    c: C,
    userID: string,
    tenant: Tenant
  ): Promise<Response | null> => {
    const allowed = await accessAllowed(c, userID, tenant);
    if (allowed === true) return null;
    if (allowed === null) {
      return refuse(label, {
        code: 'tenant_unavailable',
        message: 'Organization access is temporarily unavailable',
      });
    }
    return refuse(label, {
      code: 'organization_access_denied',
      message: 'Organization access is required',
    });
  };

  const admit = async (c: C, route: InternalRouteContract): Promise<Response | null> =>
    internalReceiver.admitSts(c.req.raw, c.env, route, {
      waitUntil: promise => c.executionCtx.waitUntil(promise),
    });

  /**
   * The hosted lifecycle route also admits Session Ingest for the user rename and the journal
   * delete it owns. Creating or advancing a hosted session would let a second workload replace
   * the producer lease, so those two operations stay with the Cloud Agent control plane even
   * though they share the route family.
   */
  const admitHostedLifecycleOperation = async (
    c: C,
    label: 'precreate' | 'advance_lease'
  ): Promise<Response | null> => {
    let workload: string | null = null;
    const refusal = await internalReceiver.admitSts(c.req.raw, c.env, HOSTED_LIFECYCLE_ROUTE, {
      waitUntil: promise => c.executionCtx.waitUntil(promise),
      onStsVerified: verified => {
        workload = verified;
        // Supplying this callback replaces the receiver's default observation, so record the
        // accepted admission here instead of losing it.
        observeInternalAuth('session-sync', label, 'sts', verified);
      },
    });
    if (refusal !== null) return refusal;
    if (workload === 'cloud-agent-next') return null;
    console.warn(
      JSON.stringify({
        event: 'session_sync_internal_refused',
        route: label,
        code: 'workload_not_allowed',
      })
    );
    return Response.json(
      { error: 'insufficient_scope', scope: HOSTED_LIFECYCLE_ROUTE.scope },
      { status: 403, headers: { 'cache-control': 'no-store' } }
    );
  };

  routes.post('/users/:userID/erase', async c => {
    const refusal = await admit(c, USER_ERASE_ROUTE);
    if (refusal !== null) return refusal;
    const userID = userParam(c.req.param('userID'));
    if (!userID.ok) return refuse('user_erase', userID.error);
    const result = await getTenantStub(c.env, { type: 'user', id: userID.value }).eraseUser({
      userID: userID.value,
    });
    return result.ok ? c.json({ accepted: true }, 202) : refuse('user_erase', result.error);
  });

  routes.post('/sessions/:id/precreate', async c => {
    const refusal = await admitHostedLifecycleOperation(c, 'precreate');
    if (refusal !== null) return refusal;
    const sessionID = sessionParam(c.req.param('id'));
    if (!sessionID.ok) return refuse('precreate', sessionID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('precreate', body.error);
    const request = hostedPrecreateRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('precreate', { code: 'invalid_request', message: 'Invalid precreate body' });
    }
    const denied = await accessRefusal(
      'precreate',
      c,
      request.data.principal.userID,
      request.data.principal.tenant
    );
    if (denied !== null) return denied;
    const result = await getSessionSyncDOStub(c.env, {
      tenant: request.data.principal.tenant,
      sessionID: sessionID.value,
    }).precreateHostedSession({ sessionID: sessionID.value, request: request.data });
    return respond('precreate', result);
  });

  routes.post('/sessions/:id/advance-lease', async c => {
    const refusal = await admitHostedLifecycleOperation(c, 'advance_lease');
    if (refusal !== null) return refusal;
    const sessionID = sessionParam(c.req.param('id'));
    if (!sessionID.ok) return refuse('advance_lease', sessionID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('advance_lease', body.error);
    const request = hostedLeaseAdvanceRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('advance_lease', {
        code: 'invalid_request',
        message: 'Invalid lease transition body',
      });
    }
    const denied = await accessRefusal(
      'advance_lease',
      c,
      request.data.principal.userID,
      request.data.principal.tenant
    );
    if (denied !== null) return denied;
    const result = await getSessionSyncDOStub(c.env, {
      tenant: request.data.principal.tenant,
      sessionID: sessionID.value,
    }).advanceProducerLease({ sessionID: sessionID.value, request: request.data });
    return respond('advance_lease', result);
  });

  routes.patch('/sessions/:id/metadata', async c => {
    const refusal = await admit(c, HOSTED_LIFECYCLE_ROUTE);
    if (refusal !== null) return refusal;
    const sessionID = sessionParam(c.req.param('id'));
    if (!sessionID.ok) return refuse('metadata', sessionID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('metadata', body.error);
    const request = hostedMetadataRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('metadata', { code: 'invalid_request', message: 'Invalid metadata body' });
    }
    const denied = await accessRefusal(
      'metadata',
      c,
      request.data.principal.userID,
      request.data.principal.tenant
    );
    if (denied !== null) return denied;
    const result = await getSessionSyncDOStub(c.env, {
      tenant: request.data.principal.tenant,
      sessionID: sessionID.value,
    }).updateHostedMetadata({ sessionID: sessionID.value, request: request.data });
    return respond('metadata', result);
  });

  routes.delete('/sessions/:id', async c => {
    const refusal = await admit(c, HOSTED_LIFECYCLE_ROUTE);
    if (refusal !== null) return refusal;
    const sessionID = sessionParam(c.req.param('id'));
    if (!sessionID.ok) return refuse('delete', sessionID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('delete', body.error);
    const request = hostedDeleteRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('delete', { code: 'invalid_request', message: 'Invalid delete body' });
    }
    // A journal deletion was authorized before this request, so a membership that ended since
    // then must not deadlock it; the session object proves the exact binding instead.
    const journal = request.data.cleanup?.mode === 'authorized_journal';
    if (!journal) {
      const denied = await accessRefusal(
        'delete',
        c,
        request.data.principal.userID,
        request.data.principal.tenant
      );
      if (denied !== null) return denied;
    }
    const result = await getSessionSyncDOStub(c.env, {
      tenant: request.data.principal.tenant,
      sessionID: sessionID.value,
    }).deleteHostedSession({ sessionID: sessionID.value, request: request.data });
    if (journal && result.ok) {
      console.info(
        JSON.stringify({ event: 'session_sync_hosted_delete_authorized', route: 'delete' })
      );
    }
    return respond('delete', result);
  });

  routes.post('/users/:userID/sessions/summaries', async c => {
    const refusal = await admit(c, SUMMARIES_ROUTE);
    if (refusal !== null) return refusal;
    const userID = userParam(c.req.param('userID'));
    if (!userID.ok) return refuse('summaries', userID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('summaries', body.error);
    const request = sessionSummariesRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('summaries', {
        code: 'invalid_request',
        message: 'Invalid summary lookup body',
      });
    }
    const denied = await accessRefusal('summaries', c, userID.value, request.data.tenant);
    if (denied !== null) return denied;
    const result = await getTenantStub(c.env, {
      type: 'user',
      id: userID.value,
    }).getSessionSummaries({ tenant: request.data.tenant, sessionIds: request.data.sessionIds });
    return respond('summaries', result);
  });

  routes.post('/users/:userID/sessions/list', async c => {
    const refusal = await admit(c, SUMMARIES_ROUTE);
    if (refusal !== null) return refusal;
    const userID = userParam(c.req.param('userID'));
    if (!userID.ok) return refuse('list', userID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('list', body.error);
    const request = sessionListRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('list', { code: 'invalid_request', message: 'Invalid list body' });
    }
    const denied = await accessRefusal('list', c, userID.value, request.data.tenant);
    if (denied !== null) return denied;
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
    return respond('list', result);
  });

  routes.post('/users/:userID/sessions/lookup', async c => {
    const refusal = await admit(c, LOOKUP_ROUTE);
    if (refusal !== null) return refusal;
    const userID = userParam(c.req.param('userID'));
    if (!userID.ok) return refuse('lookup', userID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('lookup', body.error);
    const request = sessionLookupRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('lookup', { code: 'invalid_request', message: 'Invalid lookup body' });
    }
    const result = await getTenantStub(c.env, { type: 'user', id: userID.value }).lookupSession({
      ...(request.data.sessionID === undefined ? {} : { sessionID: request.data.sessionID }),
      ...(request.data.cloudAgentSessionId === undefined
        ? {}
        : { cloudAgentSessionId: request.data.cloudAgentSessionId }),
    });
    if (!result.ok) return refuse('lookup', result.error);
    // The lookup can resolve a session from any tenant the user created. A confirmed missing
    // membership is reported as absent; an unavailable membership query is retryable, so a caller
    // never mistakes an outage for a session that does not exist.
    const summary = result.value;
    if (summary !== null) {
      const allowed = await accessAllowed(c, userID.value, summary.tenant);
      if (allowed === null) {
        return refuse('lookup', {
          code: 'tenant_unavailable',
          message: 'Organization access is temporarily unavailable',
        });
      }
      if (allowed === false) {
        return jsonResponse(null, { status: 200, headers: { 'cache-control': 'no-store' } });
      }
    }
    return jsonResponse(summary, { status: 200, headers: { 'cache-control': 'no-store' } });
  });

  return routes;
}

export const internal = createInternalRoutes();
