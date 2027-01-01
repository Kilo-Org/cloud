import { postBackendAdmission } from './backend-admission.js';
import type { BalanceOnlyResult } from './balance-validation.js';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { kilocode_users } from '@kilocode/db/schema';
import { isBlockedAccount } from '@kilocode/worker-utils/account-access';
import { queryPersonalRuntimeControlTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import {
  isPersonalRuntimeControlAdmitted,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  type PersonalRuntimeControl,
} from '@kilocode/uts-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { z } from 'zod';
import type { HonoContext } from './hono-context.js';
import { buildTrpcErrorResponse } from './trpc-error.js';
import { sessionIdSchema, type Env, type ValidatedSessionAccess } from './types.js';
import { fetchSessionMetadata } from './session/metadata.js';
import { cloudAgentFeedEnv } from './uts/feed-auth.js';

export const personalRuntimeControlRoutes = Object.fromEntries(
  Object.entries(PERSONAL_RUNTIME_CONTROL_SCOPES).map(([operation, scope]) => [
    operation,
    { scope, requiresSession: true, org: 'forbidden' } as const,
  ])
);
const gate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: personalRuntimeControlRoutes,
});

const personalRuntimeControlDbOptions = {
  connectionTimeoutMillis: 2_000,
  query_timeout: 2_000,
};

export type PersonalRuntimeControlAuthority = {
  operation: PersonalRuntimeControl;
  userId: string;
  cloudSession: string;
  bearer: string;
  /** Request-scoped WorkerDb shared between admission and target validation. */
  db?: WorkerDb;
};

function isOperation(path: string): path is PersonalRuntimeControl {
  return Object.hasOwn(PERSONAL_RUNTIME_CONTROL_SCOPES, path);
}

export async function admitPersonalRuntimeControl(
  c: Context<HonoContext>,
  bearer: string,
  url: URL,
  ctx?: SecretsExecutionContext
): Promise<PersonalRuntimeControlAuthority | Response | null> {
  const operation = url.pathname.slice('/trpc/'.length);
  if (
    !isOperation(operation) ||
    url.pathname !== `/trpc/${operation}` ||
    c.req.method !== 'POST' ||
    url.search !== ''
  )
    return null;

  const decision = await gate.decide(bearer, cloudAgentFeedEnv(c.env), operation, promise =>
    ctx?.waitUntil(promise)
  );
  if (decision.kind === 'legacy') return null;
  if (decision.kind === 'refused') {
    const response = buildTrpcErrorResponse(
      decision.response.status,
      'Runtime control authentication refused',
      operation
    );
    for (const header of ['cache-control', 'www-authenticate', 'retry-after']) {
      const value = decision.response.headers.get(header);
      if (value !== null) response.headers.set(header, value);
    }
    return response;
  }
  const { caller, claims } = decision;
  const cloudSession = sessionIdSchema.safeParse(claims.cloud_session);
  if (
    !cloudSession.success ||
    !isPersonalRuntimeControlAdmitted({
      clientId: caller.clientId,
      org: caller.org,
      actor: claims.act,
      claims,
      hasOrganizationHeader: c.req.header('x-kilocode-organizationid') !== undefined,
    })
  )
    return buildTrpcErrorResponse(403, 'Runtime control access denied', operation);

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString, personalRuntimeControlDbOptions);
  const [account] = await db
    .select({
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, caller.userId))
    .limit(1);
  if (!account || isBlockedAccount(account)) {
    return buildTrpcErrorResponse(401, 'Invalid or expired token', operation);
  }
  observeUserAuth('cloud-agent-next', 'personal_runtime', 'uts');
  return {
    operation,
    userId: caller.userId,
    cloudSession: cloudSession.data,
    bearer,
    db,
  };
}

const controlInputSchema = z.object({
  sessionId: sessionIdSchema,
  organizationId: z.never().optional(),
  userId: z.never().optional(),
});

export async function validatePersonalRuntimeControl(
  env: Env,
  authority: PersonalRuntimeControlAuthority,
  path: string,
  input: unknown
): Promise<ValidatedSessionAccess> {
  const parsed = controlInputSchema.safeParse(input);
  if (
    path !== authority.operation ||
    !parsed.success ||
    parsed.data.sessionId !== authority.cloudSession
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime control access denied' });
  }
  const { userId: kiloUserId, cloudSession: cloudAgentSessionId } = authority;
  let allowedKiloSessionId: string | undefined;
  try {
    const db =
      authority.db ?? getWorkerDb(env.HYPERDRIVE.connectionString, personalRuntimeControlDbOptions);
    const [targetResult, metadataResult] = await Promise.allSettled([
      queryPersonalRuntimeControlTarget(db, kiloUserId, cloudAgentSessionId),
      fetchSessionMetadata(env, kiloUserId, cloudAgentSessionId),
    ]);
    if (targetResult.status === 'rejected') throw targetResult.reason;
    const target = targetResult.value;
    if (target) {
      if (metadataResult.status === 'rejected') throw metadataResult.reason;
      const metadata = metadataResult.value;
      if (
        metadata?.identity.userId === kiloUserId &&
        metadata.identity.sessionId === cloudAgentSessionId &&
        metadata.identity.orgId === undefined &&
        metadata.identity.botId === undefined &&
        metadata.auth.kiloSessionId === target.kiloSessionId &&
        (metadata.workspace?.worktreeId ?? null) === target.worktreeId
      )
        allowedKiloSessionId = target.kiloSessionId;
    }
  } catch (cause) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
      cause,
    });
  }
  if (!allowedKiloSessionId)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Runtime control access denied' });
  return {
    kiloSessionId: allowedKiloSessionId,
    organizationId: null,
    kiloUserId,
    cloudAgentSessionId,
  };
}

export async function validatePersonalRuntimeControlBalance(
  env: Pick<Env, 'KILOCODE_BACKEND_BASE_URL'>,
  authority: PersonalRuntimeControlAuthority
): Promise<BalanceOnlyResult> {
  return postBackendAdmission({
    backendBaseUrl: env.KILOCODE_BACKEND_BASE_URL,
    path: '/api/cloud-agent-next/balance',
    bearer: authority.bearer,
    body: { operation: authority.operation, sessionId: authority.cloudSession },
    unavailableMessage: 'Cloud Agent balance is temporarily unavailable',
    denied: { status: 404, message: 'Session access denied' },
  });
}
