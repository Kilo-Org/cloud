import { getWorkerDb } from '@kilocode/db/client';
import { TRPCError } from '@trpc/server';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import {
  queryAccessibleCloudAgentSession,
  queryAccessibleKiloSession,
  queryRetiringHostedSession,
  type AccessibleCloudAgentSession,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { requireInteractiveSessionSso } from './interactive-session-sso.js';
import { resolveHostedRootSession } from './persistence/hosted-workspace-read.js';
import { lookupHostedSession, type HostedLifecycleEnv } from './session-sync-hosted-lifecycle.js';
import type { Env, ValidatedSessionAccess } from './types.js';

type CurrentSessionAccessRequest = {
  env: Pick<Env, 'HYPERDRIVE'> & HostedLifecycleEnv;
  kiloUserId: string;
  cloudAgentSessionId: string;
  expectedOrganizationId?: string | null;
  expectedKiloSessionId?: string;
  validatedSessionAccess?: ValidatedSessionAccess;
};

function matchesExpectedSession(
  session: AccessibleCloudAgentSession,
  request: CurrentSessionAccessRequest
): boolean {
  return (
    (request.expectedOrganizationId === undefined ||
      session.organizationId === request.expectedOrganizationId) &&
    (request.expectedKiloSessionId === undefined ||
      session.kiloSessionId === request.expectedKiloSessionId)
  );
}

/**
 * A standalone hosted chat has no workspace manifest entry and no retired session row. Its
 * existence and tenant come from the Session Sync summary index, which is user-scoped and checks
 * live organization membership itself. A failed lookup is not proof of denial: report it as
 * retryable so a stream or terminal request is not permanently refused during an outage.
 */
async function hostedSummarySession(
  request: CurrentSessionAccessRequest
): Promise<AccessibleCloudAgentSession | null> {
  if (request.env.SESSION_SYNC === undefined || request.env.STS === undefined) return null;
  let lookup: Awaited<ReturnType<typeof lookupHostedSession>>;
  try {
    lookup = await lookupHostedSession(request.env, undefined, {
      userId: request.kiloUserId,
      cloudAgentSessionId: request.cloudAgentSessionId,
    });
  } catch (error) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
      cause: error,
    });
  }
  if (!lookup.ok) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
    });
  }
  const summary = lookup.summary;
  if (summary === null || summary.cloudAgentSessionId !== request.cloudAgentSessionId) return null;
  const db = getWorkerDb(request.env.HYPERDRIVE.connectionString);
  if (
    await queryRetiringHostedSession(db, {
      kiloUserId: request.kiloUserId,
      kiloSessionId: summary.sessionID,
      organizationId: summary.tenant.type === 'organization' ? summary.tenant.id : null,
    })
  ) {
    return null;
  }
  return {
    kiloSessionId: summary.sessionID,
    organizationId: summary.tenant.type === 'organization' ? summary.tenant.id : null,
  };
}

export async function requireCurrentSessionAccess(
  request: CurrentSessionAccessRequest
): Promise<AccessibleCloudAgentSession> {
  const validatedSessionAccess = request.validatedSessionAccess;
  if (
    validatedSessionAccess?.kiloUserId === request.kiloUserId &&
    validatedSessionAccess.cloudAgentSessionId === request.cloudAgentSessionId &&
    matchesExpectedSession(validatedSessionAccess, request)
  ) {
    await requireInteractiveSessionSso(request.env, validatedSessionAccess.organizationId);
    return {
      kiloSessionId: validatedSessionAccess.kiloSessionId,
      organizationId: validatedSessionAccess.organizationId,
    };
  }

  let session: AccessibleCloudAgentSession | null;
  try {
    const db = getWorkerDb(request.env.HYPERDRIVE.connectionString);
    session = await queryAccessibleCloudAgentSession(db, {
      kiloUserId: request.kiloUserId,
      cloudAgentSessionId: request.cloudAgentSessionId,
    });
  } catch (error) {
    // Carry the underlying failure so a persistent fault is diagnosable.
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
      cause: error,
    });
  }

  if (!session) session = await hostedSummarySession(request);

  if (!session || !matchesExpectedSession(session, request)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }

  // The session a handler reached names the organization whose live SSO policy decides an
  // interactive personal credential: ownership alone never stands in for the organization's
  // sign-in requirement.
  await requireInteractiveSessionSso(request.env, session.organizationId);

  return {
    kiloSessionId: session.kiloSessionId,
    organizationId: session.organizationId,
  };
}

export function projectSessionAccessHttpError(error: unknown): Response {
  if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
    return new Response('Session access denied', { status: 403 });
  }
  return new Response('Session access is temporarily unavailable', { status: 503 });
}

/** A clone source the caller may read, with the Session DO that holds its native transcript. */
export type CloneSourceAccess = {
  kiloSessionId: string;
  organizationId: string | null;
  cloudAgentSessionId?: string;
};

/**
 * Resolves a clone source the caller may copy: ownership, live organization access and
 * source/destination tenant equality. The workspace manifest or retired row answers for a chat
 * with workspace membership; a standalone hosted chat has neither, so its user-scoped Session
 * Sync summary is the authority. A retirement or a deleting workspace denies the source.
 */
export async function resolveCloneSource(
  env: Pick<Env, 'HYPERDRIVE'> & HostedLifecycleEnv,
  ctx: SecretsExecutionContext | undefined,
  params: { kiloUserId: string; kiloSessionId: string; organizationId: string | null }
): Promise<CloneSourceAccess | null> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const session = await queryAccessibleKiloSession(db, {
    kiloUserId: params.kiloUserId,
    kiloSessionId: params.kiloSessionId,
    expectedOrganizationId: params.organizationId,
  });
  if (session !== null) {
    // The legacy accessible query has no workspace-deletion filter, and the legacy root shortcut
    // in resolveHostedRootSession has none either: a legacy-backed chat in a deleting workspace
    // must not be cloned while its membership is being removed.
    if (
      await queryRetiringHostedSession(db, {
        kiloUserId: params.kiloUserId,
        kiloSessionId: params.kiloSessionId,
        organizationId: session.organizationId,
      })
    ) {
      return null;
    }
    const root = await resolveHostedRootSession(db, {
      kiloUserId: params.kiloUserId,
      kiloSessionId: params.kiloSessionId,
      organizationId: params.organizationId,
    });
    return {
      kiloSessionId: session.kiloSessionId,
      organizationId: session.organizationId,
      ...(root === null ? {} : { cloudAgentSessionId: root.cloudAgentSessionId }),
    };
  }
  // A standalone hosted chat has no workspace manifest entry and no retired row.
  if (env.SESSION_SYNC === undefined || env.STS === undefined) return null;
  let lookup: Awaited<ReturnType<typeof lookupHostedSession>>;
  try {
    lookup = await lookupHostedSession(env, ctx, {
      userId: params.kiloUserId,
      sessionId: params.kiloSessionId,
    });
  } catch (error) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
      cause: error,
    });
  }
  if (!lookup.ok) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session access is temporarily unavailable',
    });
  }
  const summary = lookup.summary;
  if (summary === null || summary.sessionID !== params.kiloSessionId) return null;
  const organizationId = summary.tenant.type === 'organization' ? summary.tenant.id : null;
  if (organizationId !== params.organizationId) return null;
  if (
    organizationId !== null &&
    !(await hasOrganizationAccess(db, { kiloUserId: params.kiloUserId, organizationId }))
  ) {
    return null;
  }
  if (
    await queryRetiringHostedSession(db, {
      kiloUserId: params.kiloUserId,
      kiloSessionId: params.kiloSessionId,
      organizationId,
    })
  ) {
    return null;
  }
  if (summary.cloudAgentSessionId === null) return null;
  return {
    kiloSessionId: summary.sessionID,
    organizationId,
    cloudAgentSessionId: summary.cloudAgentSessionId,
  };
}
