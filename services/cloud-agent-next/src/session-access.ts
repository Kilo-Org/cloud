import { getWorkerDb } from '@kilocode/db/client';
import { TRPCError } from '@trpc/server';
import {
  queryAccessibleCloudAgentSession,
  type AccessibleCloudAgentSession,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import { requireInteractiveSessionSso } from './interactive-session-sso.js';
import type { Env, ValidatedSessionAccess } from './types.js';

type CurrentSessionAccessRequest = {
  env: Pick<Env, 'HYPERDRIVE'>;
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
