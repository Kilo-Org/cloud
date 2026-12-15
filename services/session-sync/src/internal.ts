import { getWorkerDb } from '@kilocode/db/client';
import {
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
} from '@kilocode/db/schema';
import { CODE_REVIEWER_SUBJECT_PREFIX } from '@kilocode/uts-contracts';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import type { InternalRouteContract } from '@kilocode/worker-utils/internal-service-receiver';
import { organizationAccessQuery } from '@kilocode/worker-utils/organization-membership';
import {
  botReviewSessionLookupRequestSchema,
  hostedDeleteRequestSchema,
  hostedLeaseAdvanceRequestSchema,
  hostedMetadataRequestSchema,
  hostedPrecreateRequestSchema,
  revocationCleanupSessionsRequestSchema,
  sessionIdentityLookupRequestSchema,
  sessionListRequestSchema,
  sessionLookupRequestSchema,
  sessionScopesRequestSchema,
  sessionSummariesRequestSchema,
  SESSION_SYNC_INTERNAL_BODY_BYTES,
  type ResolvedSessionScope,
  type SessionIdentityLookupResponse,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { and, eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';

import {
  BOT_REVIEW_ROUTE,
  HOSTED_LIFECYCLE_ROUTE,
  IDENTITY_ROUTE,
  internalReceiver,
  LOOKUP_ROUTE,
  REVOCATION_CLEANUP_ROUTE,
  SESSION_SCOPE_ROUTE,
  SUMMARIES_ROUTE,
  USER_ERASE_ROUTE,
} from './internal-receiver';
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
  | 'lookup'
  | 'identity'
  | 'bot_review'
  | 'scopes'
  | 'revocation_cleanup';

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

/** Whether the named creator is a bot account, the trusted binding a bot-review lookup needs. */
export type BotReviewCreatorCheck = (
  env: Pick<Env, 'HYPERDRIVE'>,
  input: { userID: string }
) => Promise<boolean>;

export async function liveBotReviewCreatorCheck(
  env: Pick<Env, 'HYPERDRIVE'>,
  input: { userID: string }
): Promise<boolean> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const rows = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(and(eq(kilocode_users.id, input.userID), eq(kilocode_users.is_bot, true)))
    .limit(1);
  return rows.length > 0;
}

/** The one trusted code-review execution creator for an organization. */
export function botReviewCreatorUserID(organizationID: string): string {
  return `${CODE_REVIEWER_SUBJECT_PREFIX}-${organizationID}`;
}

export type BotReviewBindingResult = 'ok' | 'not_found' | 'conflict';

/** Checks that a trusted review or attempt record owns the requested session identifiers. */
export type BotReviewBindingCheck = (
  env: Pick<Env, 'HYPERDRIVE'>,
  input: {
    organizationID: string;
    reviewID?: string;
    attemptID?: string;
    sessionID?: string;
    cloudAgentSessionId?: string;
  }
) => Promise<BotReviewBindingResult>;

export async function liveBotReviewBindingCheck(
  env: Pick<Env, 'HYPERDRIVE'>,
  input: {
    organizationID: string;
    reviewID?: string;
    attemptID?: string;
    sessionID?: string;
    cloudAgentSessionId?: string;
  }
): Promise<BotReviewBindingResult> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  let record: { cloudAgentSessionId: string | null; cliSessionId: string | null } | undefined;
  if (input.reviewID !== undefined) {
    const [row] = await db
      .select({
        cloudAgentSessionId: cloud_agent_code_reviews.session_id,
        cliSessionId: cloud_agent_code_reviews.cli_session_id,
      })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          eq(cloud_agent_code_reviews.id, input.reviewID),
          eq(cloud_agent_code_reviews.owned_by_organization_id, input.organizationID)
        )
      )
      .limit(1);
    record = row;
  } else if (input.attemptID !== undefined) {
    const [row] = await db
      .select({
        attemptSessionId: cloud_agent_code_review_attempts.session_id,
        attemptCliSessionId: cloud_agent_code_review_attempts.cli_session_id,
        reviewSessionId: cloud_agent_code_reviews.session_id,
        reviewCliSessionId: cloud_agent_code_reviews.cli_session_id,
      })
      .from(cloud_agent_code_review_attempts)
      .innerJoin(
        cloud_agent_code_reviews,
        eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
      )
      .where(
        and(
          eq(cloud_agent_code_review_attempts.id, input.attemptID),
          eq(cloud_agent_code_reviews.owned_by_organization_id, input.organizationID)
        )
      )
      .limit(1);
    if (row !== undefined) {
      record = {
        cloudAgentSessionId: row.attemptSessionId ?? row.reviewSessionId,
        cliSessionId: row.attemptCliSessionId ?? row.reviewCliSessionId,
      };
    }
  }
  if (record === undefined) return 'not_found';
  if (
    input.cloudAgentSessionId !== undefined &&
    record.cloudAgentSessionId !== input.cloudAgentSessionId
  ) {
    return 'conflict';
  }
  if (input.sessionID !== undefined && record.cliSessionId !== input.sessionID) {
    return 'conflict';
  }
  return 'ok';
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
  organizationAccess: OrganizationAccessCheck = liveOrganizationAccess,
  botReviewCreatorCheck: BotReviewCreatorCheck = liveBotReviewCreatorCheck,
  botReviewBindingCheck: BotReviewBindingCheck = liveBotReviewBindingCheck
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
   * Resolves the native lineage of a summary whose row carries no Cloud Agent binding. Hosted
   * root rows answer `hosted` directly; local or descendant rows read their native session entity
   * through the session object. For a descendant, the ancestor chain is followed through the
   * creator index to the hosted root, so `rootCloudAgentSessionId` is the authoritative upload
   * scope the caller's assertion must match. A failure stays retryable instead of guessing.
   */
  const enrichIdentityLineage = async (
    c: C,
    userID: string,
    response: SessionIdentityLookupResponse
  ): Promise<Result<SessionIdentityLookupResponse>> => {
    if (response.outcome !== 'live' || response.lineage.kind !== 'unknown') return ok(response);
    const sessionID = response.summary.sessionID;
    const tenant = response.summary.tenant;
    const readParent = async (targetSessionID: string, targetTenant: Tenant) => {
      try {
        return await getSessionSyncDOStub(c.env, {
          tenant: targetTenant,
          sessionID: targetSessionID,
        }).sessionParent({
          principal: { userID, tenant: targetTenant },
          sessionID: targetSessionID,
        });
      } catch {
        return fail('tenant_unavailable', 'Session lineage is temporarily unavailable');
      }
    };
    const parent = await readParent(sessionID, tenant);
    if (!parent.ok) return parent;
    if (parent.value.parentSessionId === null) {
      return ok({ ...response, lineage: { kind: 'local_cli', parentSessionId: null } });
    }
    const immediateParentSessionId = parent.value.parentSessionId;
    const visited = new Set<string>([sessionID]);
    let current = immediateParentSessionId;
    let rootCloudAgentSessionId: string | null = null;
    for (let depth = 0; depth < 64; depth += 1) {
      if (visited.has(current)) break;
      visited.add(current);
      let lookup: Result<SessionIdentityLookupResponse>;
      try {
        lookup = await getTenantStub(c.env, { type: 'user', id: userID }).lookupSessionIdentity({
          sessionID: current,
        });
      } catch {
        return fail('tenant_unavailable', 'Session lineage is temporarily unavailable');
      }
      if (!lookup.ok) return lookup;
      if (lookup.value.outcome !== 'live') break;
      const ancestor = lookup.value.summary;
      if (ancestor.tenant.type !== tenant.type || ancestor.tenant.id !== tenant.id) {
        break;
      }
      if (ancestor.cloudAgentSessionId !== null) {
        rootCloudAgentSessionId = ancestor.cloudAgentSessionId;
        break;
      }
      const next = await readParent(ancestor.sessionID, ancestor.tenant);
      if (!next.ok) return next;
      if (next.value.parentSessionId === null) break;
      current = next.value.parentSessionId;
    }
    return ok({
      ...response,
      lineage: {
        kind: 'descendant',
        parentSessionId: immediateParentSessionId,
        rootCloudAgentSessionId,
      },
    });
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

  routes.post('/users/:userID/sessions/identity', async c => {
    const refusal = await admit(c, IDENTITY_ROUTE);
    if (refusal !== null) return refusal;
    const userID = userParam(c.req.param('userID'));
    if (!userID.ok) return refuse('identity', userID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('identity', body.error);
    const request = sessionIdentityLookupRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('identity', {
        code: 'invalid_request',
        message: 'Invalid identity lookup body',
      });
    }
    const result = await getTenantStub(c.env, {
      type: 'user',
      id: userID.value,
    }).lookupSessionIdentity({
      ...(request.data.sessionID === undefined ? {} : { sessionID: request.data.sessionID }),
      ...(request.data.cloudAgentSessionId === undefined
        ? {}
        : { cloudAgentSessionId: request.data.cloudAgentSessionId }),
      ...(request.data.tenant === undefined ? {} : { tenant: request.data.tenant }),
    });
    if (!result.ok) return refuse('identity', result.error);
    const response = result.value;
    if (response.outcome === 'live' || response.outcome === 'deleted') {
      const tenant = response.outcome === 'live' ? response.summary.tenant : response.tenant;
      const allowed = await accessAllowed(c, userID.value, tenant);
      if (allowed === null) {
        return refuse('identity', {
          code: 'tenant_unavailable',
          message: 'Organization access is temporarily unavailable',
        });
      }
      if (!allowed) {
        return jsonResponse(
          { outcome: 'revoked' },
          { status: 200, headers: { 'cache-control': 'no-store' } }
        );
      }
      if (response.outcome === 'live') {
        const enriched = await enrichIdentityLineage(c, userID.value, response);
        if (!enriched.ok) return refuse('identity', enriched.error);
        return jsonResponse(enriched.value, {
          status: 200,
          headers: { 'cache-control': 'no-store' },
        });
      }
    }
    return jsonResponse(response, { status: 200, headers: { 'cache-control': 'no-store' } });
  });

  routes.post('/bot-reviews/sessions/lookup', async c => {
    const refusal = await admit(c, BOT_REVIEW_ROUTE);
    if (refusal !== null) return refusal;
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('bot_review', body.error);
    const request = botReviewSessionLookupRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('bot_review', {
        code: 'invalid_request',
        message: 'Invalid bot review lookup body',
      });
    }
    if (request.data.creatorUserID !== botReviewCreatorUserID(request.data.organizationID)) {
      return refuse('bot_review', {
        code: 'trusted_bot_creator_required',
        message: 'The creator is not the organization code-review bot',
      });
    }
    let trusted: boolean;
    try {
      trusted = await botReviewCreatorCheck(c.env, { userID: request.data.creatorUserID });
    } catch {
      return refuse('bot_review', {
        code: 'tenant_unavailable',
        message: 'The trusted creator check is temporarily unavailable',
      });
    }
    if (!trusted) {
      return refuse('bot_review', {
        code: 'trusted_bot_creator_required',
        message: 'The creator is not a trusted code-review bot',
      });
    }
    const tenant: Tenant = { type: 'organization', id: request.data.organizationID };
    const allowed = await accessAllowed(c, request.data.creatorUserID, tenant);
    if (allowed === null) {
      return refuse('bot_review', {
        code: 'tenant_unavailable',
        message: 'Organization access is temporarily unavailable',
      });
    }
    if (!allowed) {
      return jsonResponse(
        { outcome: 'revoked' },
        { status: 200, headers: { 'cache-control': 'no-store' } }
      );
    }
    let binding: BotReviewBindingResult;
    try {
      binding = await botReviewBindingCheck(c.env, {
        organizationID: request.data.organizationID,
        ...(request.data.reviewID === undefined ? {} : { reviewID: request.data.reviewID }),
        ...(request.data.attemptID === undefined ? {} : { attemptID: request.data.attemptID }),
        ...(request.data.sessionID === undefined ? {} : { sessionID: request.data.sessionID }),
        ...(request.data.cloudAgentSessionId === undefined
          ? {}
          : { cloudAgentSessionId: request.data.cloudAgentSessionId }),
      });
    } catch {
      return refuse('bot_review', {
        code: 'tenant_unavailable',
        message: 'The review binding check is temporarily unavailable',
      });
    }
    if (binding !== 'ok') {
      return jsonResponse(
        { outcome: 'conflict' },
        { status: 200, headers: { 'cache-control': 'no-store' } }
      );
    }
    const result = await getTenantStub(c.env, {
      type: 'user',
      id: request.data.creatorUserID,
    }).lookupSessionIdentity({
      ...(request.data.sessionID === undefined ? {} : { sessionID: request.data.sessionID }),
      ...(request.data.cloudAgentSessionId === undefined
        ? {}
        : { cloudAgentSessionId: request.data.cloudAgentSessionId }),
      tenant,
    });
    if (!result.ok) return refuse('bot_review', result.error);
    if (result.value.outcome === 'live') {
      const enriched = await enrichIdentityLineage(c, request.data.creatorUserID, result.value);
      if (!enriched.ok) return refuse('bot_review', enriched.error);
      return jsonResponse(enriched.value, {
        status: 200,
        headers: { 'cache-control': 'no-store' },
      });
    }
    return jsonResponse(result.value, { status: 200, headers: { 'cache-control': 'no-store' } });
  });

  routes.post('/users/:userID/sessions/scopes', async c => {
    const refusal = await admit(c, SESSION_SCOPE_ROUTE);
    if (refusal !== null) return refusal;
    const userID = userParam(c.req.param('userID'));
    if (!userID.ok) return refuse('scopes', userID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('scopes', body.error);
    const request = sessionScopesRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('scopes', { code: 'invalid_request', message: 'Invalid session scope body' });
    }
    const result = await getTenantStub(c.env, {
      type: 'user',
      id: userID.value,
    }).resolveSessionScopes({
      sessionIds: request.data.sessionIds,
    });
    if (!result.ok) return refuse('scopes', result.error);
    const sessions: ResolvedSessionScope[] = [];
    for (const scope of result.value.sessions) {
      if (scope.outcome !== 'live' && scope.outcome !== 'deleted') {
        sessions.push(scope);
        continue;
      }
      const tenant = scope.tenant;
      const allowed = await accessAllowed(c, userID.value, tenant);
      if (allowed === null) {
        return refuse('scopes', {
          code: 'tenant_unavailable',
          message: 'Organization access is temporarily unavailable',
        });
      }
      if (!allowed || (tenant.type === 'user' && tenant.id !== userID.value)) {
        sessions.push({ outcome: 'revoked', sessionID: scope.sessionID, tenant });
        continue;
      }
      sessions.push(scope);
    }
    return jsonResponse({ sessions }, { status: 200, headers: { 'cache-control': 'no-store' } });
  });

  routes.post('/organization-member-removal/users/:userID/sessions', async c => {
    const refusal = await admit(c, REVOCATION_CLEANUP_ROUTE);
    if (refusal !== null) return refusal;
    const userID = userParam(c.req.param('userID'));
    if (!userID.ok) return refuse('revocation_cleanup', userID.error);
    const body = await readJson(c.req.raw);
    if (!body.ok) return refuse('revocation_cleanup', body.error);
    const request = revocationCleanupSessionsRequestSchema.safeParse(body.value);
    if (!request.success) {
      return refuse('revocation_cleanup', {
        code: 'invalid_request',
        message: 'Invalid revocation cleanup body',
      });
    }
    // This route is the explicit cleanup exception: the member's live membership may already be
    // gone, so it lists only bound session identifiers of the named organization tenant.
    const result = await getTenantStub(c.env, {
      type: 'user',
      id: userID.value,
    }).listSessionSummaries({
      tenant: { type: 'organization', id: request.data.organizationID },
      cloudAgentOnly: true,
      ...(request.data.cursor === undefined ? {} : { cursor: request.data.cursor }),
      ...(request.data.limit === undefined ? {} : { limit: request.data.limit }),
    });
    if (!result.ok) return refuse('revocation_cleanup', result.error);
    return jsonResponse(
      {
        sessions: result.value.summaries.flatMap(summary =>
          summary.cloudAgentSessionId === null
            ? []
            : [
                {
                  sessionID: summary.sessionID,
                  cloudAgentSessionId: summary.cloudAgentSessionId,
                },
              ]
        ),
        nextCursor: result.value.nextCursor,
      },
      { status: 200, headers: { 'cache-control': 'no-store' } }
    );
  });

  return routes;
}

export const internal = createInternalRoutes();
