import { postBackendAdmission } from './backend-admission.js';
import type { BalanceOnlyResult } from './balance-validation.js';
import { getWorkerDb } from '@kilocode/db/client';
import {
  queryPersonalRuntimeControlAccountAndTarget,
  queryPersonalRuntimeControlTarget,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import {
  CLOUD_AGENT_NEXT_AUDIENCE,
  isPersonalRuntimeControlAdmitted,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  type PersonalRuntimeControl,
} from '@kilocode/uts-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { TRPCError } from '@trpc/server';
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
  audience: CLOUD_AGENT_NEXT_AUDIENCE,
  routes: personalRuntimeControlRoutes,
});

export type PersonalRuntimeControlTarget = {
  kiloSessionId: string;
  worktreeId: string | null;
};

export type PersonalRuntimeControlAuthority = {
  operation: PersonalRuntimeControl;
  userId: string;
  cloudSession: string;
  bearer: string;
  target?: PersonalRuntimeControlTarget | null;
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

  const db = getWorkerDb(c.env.HYPERDRIVE.connectionString, {
    connectionTimeoutMillis: 2_000,
    query_timeout: 2_000,
  });
  const lookup = await queryPersonalRuntimeControlAccountAndTarget(
    db,
    caller.userId,
    cloudSession.data
  );
  if (!lookup.account || lookup.account.blocked) {
    return buildTrpcErrorResponse(401, 'Invalid or expired token', operation);
  }
  observeUserAuth('cloud-agent-next', 'personal_runtime', 'uts');
  return {
    operation,
    userId: caller.userId,
    cloudSession: cloudSession.data,
    bearer,
    target: lookup.target,
  };
}

function metadataMatchesTarget(
  metadata: Awaited<ReturnType<typeof fetchSessionMetadata>>,
  kiloUserId: string,
  cloudAgentSessionId: string,
  target: PersonalRuntimeControlTarget
): boolean {
  return (
    metadata?.identity.userId === kiloUserId &&
    metadata.identity.sessionId === cloudAgentSessionId &&
    metadata.identity.orgId === undefined &&
    metadata.identity.botId === undefined &&
    metadata.auth.kiloSessionId === target.kiloSessionId &&
    (metadata.workspace?.worktreeId ?? null) === target.worktreeId
  );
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
    if (authority.target !== undefined) {
      const target = authority.target;
      if (target !== null) {
        const metadata = await fetchSessionMetadata(env, kiloUserId, cloudAgentSessionId);
        if (metadataMatchesTarget(metadata, kiloUserId, cloudAgentSessionId, target))
          allowedKiloSessionId = target.kiloSessionId;
      }
    } else {
      const db = getWorkerDb(env.HYPERDRIVE.connectionString);
      const [targetResult, metadataResult] = await Promise.allSettled([
        queryPersonalRuntimeControlTarget(db, kiloUserId, cloudAgentSessionId),
        fetchSessionMetadata(env, kiloUserId, cloudAgentSessionId),
      ]);
      if (targetResult.status === 'rejected') throw targetResult.reason;
      const target = targetResult.value;
      if (target) {
        if (metadataResult.status === 'rejected') throw metadataResult.reason;
        const metadata = metadataResult.value;
        if (metadataMatchesTarget(metadata, kiloUserId, cloudAgentSessionId, target))
          allowedKiloSessionId = target.kiloSessionId;
      }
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
