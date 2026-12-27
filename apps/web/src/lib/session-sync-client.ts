import 'server-only';

import jwt from 'jsonwebtoken';
import { TRPCError } from '@trpc/server';
import type { z } from 'zod';
import type { User } from '@kilocode/db/schema';
import {
  errorBodySchema,
  exchangeResponseSchema,
  pageSchema,
  receiptSchema,
  sessionStateSchema,
  sessionStatusSchema,
  type BatchRequestInput,
  type Page,
  type Receipt,
  type SessionState,
  type SessionStatus,
  type pageQuerySchema,
  type registerRequestSchema,
  type statusRequestSchema,
} from '@kilocode/session-ingest-contracts';
import {
  createSessionTranscriptClaims,
  SESSION_TRANSCRIPT_TOKEN_SCHEME,
  signSessionTranscriptToken,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
  fetchWithinBudget,
  readJsonWithinBudget,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';
import { SESSION_SYNC_WORKER_URL } from '@/lib/web-config.server';

/** Mutation requests exchange a very short-lived caller credential for a sync grant. */
const EXCHANGE_CREDENTIAL_TTL_SECONDS = 60;
const ERROR_BODY_EXCERPT_CHARS = 4_096;

export type SessionSyncUser = Pick<User, 'id' | 'api_token_pepper'>;

type UpstreamBudget = {
  readonly signal: AbortSignal;
  remainingBudgetMs(): number;
};

/** Services one upstream deadline across credential setup, fetches, and body reads. */
async function withUpstreamBudget<T>(work: (budget: UpstreamBudget) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const deadlineError = new ServiceFetchTimeoutError(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  const deadlineAt = performance.now() + CONTROL_PLANE_UPSTREAM_BUDGET_MS;
  const timer = setTimeout(() => controller.abort(deadlineError), CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  try {
    return await work({
      signal: controller.signal,
      remainingBudgetMs: () => Math.max(0, deadlineAt - performance.now()),
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof ServiceFetchTimeoutError) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session sync is unavailable',
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function readSigningSecret(budget: UpstreamBudget): Promise<string> {
  return untilAborted(readNextAuthSecret(), budget.signal);
}

function configuredWorkerUrl(): string {
  if (!SESSION_SYNC_WORKER_URL) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Session sync is not configured',
    });
  }
  return SESSION_SYNC_WORKER_URL.replace(/\/+$/, '');
}

function trpcCodeForSyncError(status: number, code: string | undefined): TRPCError['code'] {
  switch (code) {
    case 'invalid_request':
    case 'blob_hash_mismatch':
    case 'length_required':
    case 'request_too_large':
    case 'json_budget_exceeded':
    case 'storage_budget_exceeded':
    case 'tenant_budget_exceeded':
    case 'method_not_allowed':
    case 'payload_too_large':
      return 'BAD_REQUEST';
    case 'unauthenticated':
    case 'invalid_grant':
    case 'invalid_credential':
    case 'account_blocked':
      return 'UNAUTHORIZED';
    case 'creator_mismatch':
    case 'organization_access_denied':
    case 'sso_required':
    case 'unsupported_credential':
      return 'FORBIDDEN';
    case 'not_found':
    case 'session_not_found':
    case 'blob_not_found':
    case 'session_deleted':
      return 'NOT_FOUND';
    case 'source_conflict':
    case 'epoch_conflict':
    case 'producer_fenced':
    case 'session_type_conflict':
    case 'batch_conflict':
    case 'batch_superseded':
    case 'position_conflict':
    case 'blob_missing':
    case 'revision_changed':
    case 'upload_in_progress':
      return 'CONFLICT';
    case 'upload_timeout':
    case 'request_timeout':
      return 'TIMEOUT';
    case 'rate_limited':
      return 'TOO_MANY_REQUESTS';
    case 'tenant_unavailable':
    case 'service_overloaded':
    case 'auth_unavailable':
      return 'SERVICE_UNAVAILABLE';
    case 'internal_error':
      return 'INTERNAL_SERVER_ERROR';
    default:
      if (status === 400 || status === 411 || status === 413 || status === 422) {
        return 'BAD_REQUEST';
      }
      if (status === 401) return 'UNAUTHORIZED';
      if (status === 403) return 'FORBIDDEN';
      if (status === 404 || status === 410) return 'NOT_FOUND';
      if (status === 408) return 'TIMEOUT';
      if (status === 409) return 'CONFLICT';
      if (status === 429) return 'TOO_MANY_REQUESTS';
      if (status === 503 || status === 504) return 'SERVICE_UNAVAILABLE';
      if (status >= 500) return 'INTERNAL_SERVER_ERROR';
      return 'BAD_GATEWAY';
  }
}

async function readWorkerError(
  response: Response,
  remainingBudgetMs: number,
  signal: AbortSignal
): Promise<{ code?: string; message?: string }> {
  try {
    const text = await readTextWithinBudget(
      response,
      Math.max(0, remainingBudgetMs),
      CONTROL_PLANE_UPSTREAM_BUDGET_MS,
      ERROR_BODY_EXCERPT_CHARS,
      signal
    );
    const parsed = errorBodySchema.safeParse(JSON.parse(text));
    return parsed.success
      ? { code: parsed.data.error.code, message: parsed.data.error.message }
      : {};
  } catch {
    return {};
  }
}

async function requestWorkerJson<T>(
  url: string,
  init: RequestInit,
  schema: z.ZodType<T>,
  budget: UpstreamBudget
): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithinBudget(
      url,
      { ...init, cache: 'no-store', redirect: 'error', signal: budget.signal },
      { budgetMs: budget.remainingBudgetMs() }
    );
  } catch (error) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session sync is unavailable',
      cause: error,
    });
  }

  if (!response.ok) {
    const failure = await readWorkerError(response, budget.remainingBudgetMs(), budget.signal);
    throw new TRPCError({
      code: trpcCodeForSyncError(response.status, failure.code),
      message: failure.message ?? `Session sync request failed (${response.status})`,
      cause: { status: response.status, code: failure.code },
    });
  }

  try {
    const raw = await readJsonWithinBudget(
      response,
      budget.remainingBudgetMs(),
      CONTROL_PLANE_UPSTREAM_BUDGET_MS,
      budget.signal
    );
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Invalid response from session sync',
        cause: parsed.error,
      });
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof ServiceFetchTimeoutError) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session sync is unavailable',
        cause: error,
      });
    }
    if (error instanceof SyntaxError) {
      throw new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Invalid response from session sync',
        cause: error,
      });
    }
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session sync is unavailable',
      cause: error,
    });
  }
}

function sessionPath(sessionId: string): string {
  let encodedSessionId: string;
  try {
    encodedSessionId = encodeURIComponent(sessionId);
  } catch (error) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Session ID cannot contain unpaired surrogates',
      cause: error,
    });
  }
  return `${configuredWorkerUrl()}/v1/sessions/${encodedSessionId}`;
}

async function transcriptAuthorization(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null,
  budget: UpstreamBudget
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const environment = process.env.VERCEL_TARGET_ENV ?? process.env.NODE_ENV;
  const token = await signSessionTranscriptToken(
    createSessionTranscriptClaims({
      userId: user.id,
      sessionId,
      organizationId,
      environment,
      now,
    }),
    await readSigningSecret(budget)
  );
  return `${SESSION_TRANSCRIPT_TOKEN_SCHEME} ${token}`;
}

async function mutationAuthorization(
  user: SessionSyncUser,
  organizationId: string | null,
  budget: UpstreamBudget
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const credential = jwt.sign(
    buildModernKiloTokenPayload({
      userId: user.id,
      pepper: user.api_token_pepper,
      env: process.env.NODE_ENV,
      audience: KILO_API_AUDIENCE,
      issuedAt: now,
      expiresAt: now + EXCHANGE_CREDENTIAL_TTL_SECONDS,
      tokenPurpose: 'human-api',
      credentialExchange: true,
    }),
    await readSigningSecret(budget),
    { algorithm: 'HS256' }
  );
  const exchanged = await requestWorkerJson(
    `${configuredWorkerUrl()}/v1/auth/exchange`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${credential}`,
      },
      body: JSON.stringify({
        version: 1,
        ...(organizationId === null ? {} : { organizationID: organizationId }),
      }),
    },
    exchangeResponseSchema,
    budget
  );
  const expectedTenant =
    organizationId === null
      ? { type: 'user' as const, id: user.id }
      : { type: 'organization' as const, id: organizationId };
  if (
    exchanged.userID !== user.id ||
    exchanged.tenant.type !== expectedTenant.type ||
    exchanged.tenant.id.toLowerCase() !== expectedTenant.id.toLowerCase()
  ) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Invalid response from session sync',
    });
  }
  return `Bearer ${exchanged.token}`;
}

export async function sessionSyncGetState(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null
): Promise<SessionState> {
  return await withUpstreamBudget(async budget => {
    return await requestWorkerJson(
      sessionPath(sessionId),
      {
        method: 'GET',
        headers: {
          authorization: await transcriptAuthorization(user, sessionId, organizationId, budget),
        },
      },
      sessionStateSchema,
      budget
    );
  });
}

export async function sessionSyncGetEntities(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null,
  query: z.infer<typeof pageQuerySchema>
): Promise<Page> {
  const search = new URLSearchParams();
  if (query.cursor !== undefined) search.set('cursor', query.cursor);
  if (query.limit !== undefined) search.set('limit', String(query.limit));
  if (query.revision !== undefined) search.set('revision', String(query.revision));
  const suffix = search.size === 0 ? '' : `?${search.toString()}`;
  return await withUpstreamBudget(async budget => {
    return await requestWorkerJson(
      `${sessionPath(sessionId)}/entities${suffix}`,
      {
        method: 'GET',
        headers: {
          authorization: await transcriptAuthorization(user, sessionId, organizationId, budget),
        },
      },
      pageSchema,
      budget
    );
  });
}

export async function sessionSyncRegister(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null,
  request: z.infer<typeof registerRequestSchema>
): Promise<SessionState> {
  return await mutateSessionJson(
    user,
    sessionId,
    organizationId,
    { method: 'PUT', body: JSON.stringify(request) },
    sessionStateSchema
  );
}

export async function sessionSyncDelete(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null
): Promise<SessionState> {
  return await mutateSessionJson(
    user,
    sessionId,
    organizationId,
    { method: 'DELETE' },
    sessionStateSchema
  );
}

export async function sessionSyncApplyBatch(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null,
  batch: BatchRequestInput
): Promise<Receipt> {
  const body = JSON.stringify({
    version: batch.version,
    sourceID: batch.sourceID,
    batchID: batch.batchID,
    after: batch.after,
    through: batch.through,
    changes: batch.changes,
  });
  return await mutateSessionJson(
    user,
    sessionId,
    organizationId,
    { method: 'POST', path: '/batches', body },
    receiptSchema
  );
}

export async function sessionSyncSetStatus(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null,
  request: z.infer<typeof statusRequestSchema>
): Promise<SessionStatus> {
  return await mutateSessionJson(
    user,
    sessionId,
    organizationId,
    { method: 'PUT', path: '/status', body: JSON.stringify(request) },
    sessionStatusSchema
  );
}

async function mutateSessionJson<T>(
  user: SessionSyncUser,
  sessionId: string,
  organizationId: string | null,
  init: { method: 'PUT' | 'DELETE' | 'POST'; path?: string; body?: string },
  schema: z.ZodType<T>
): Promise<T> {
  return await withUpstreamBudget(async budget => {
    const url =
      init.path === undefined ? sessionPath(sessionId) : `${sessionPath(sessionId)}${init.path}`;
    return await requestWorkerJson(
      url,
      {
        method: init.method,
        headers: {
          authorization: await mutationAuthorization(user, organizationId, budget),
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
      },
      schema,
      budget
    );
  });
}
