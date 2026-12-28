import { AsyncLocalStorage } from 'node:async_hooks';
import { getWorkerDb } from '@kilocode/db/client';
import { TRPCError } from '@trpc/server';
import {
  queryAccessibleCloudAgentSession,
  queryAccessibleCloudAgentSessions,
  type AccessibleCloudAgentSession,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import { requireInteractiveSessionSso } from './interactive-session-sso.js';
import { canonicalOrganizationId, sameOrganizationId } from './shared/organization-id.js';
import type { Env, ValidatedSessionAccess } from './types.js';

type CurrentSessionAccessRequest = {
  env: Pick<Env, 'HYPERDRIVE'>;
  kiloUserId: string;
  cloudAgentSessionId: string;
  expectedOrganizationId?: string | null;
  expectedKiloSessionId?: string;
  validatedSessionAccess?: ValidatedSessionAccess;
};

type ExpectedSessionMatch = Pick<
  CurrentSessionAccessRequest,
  'expectedOrganizationId' | 'expectedKiloSessionId'
>;

/**
 * Session access records already validated by this request's middleware, keyed by session ID.
 * Bound to the request via `withValidatedSessionAccessCache` so nothing outlives the request.
 */
const validatedSessionAccessCache = new AsyncLocalStorage<Map<string, ValidatedSessionAccess>>();

/**
 * Runs a request handler with the session access records the middleware already validated,
 * letting downstream handlers reuse them without querying Postgres again.
 */
export function withValidatedSessionAccessCache<T>(
  entries: readonly ValidatedSessionAccess[] | undefined,
  run: () => T
): T {
  if (entries === undefined || entries.length === 0) return run();
  const cache = new Map<string, ValidatedSessionAccess>();
  for (const entry of entries) cache.set(entry.cloudAgentSessionId, entry);
  return validatedSessionAccessCache.run(cache, run);
}

function matchesExpectedSession(
  session: AccessibleCloudAgentSession,
  request: ExpectedSessionMatch
): boolean {
  return (
    (request.expectedOrganizationId === undefined ||
      sameOrganizationId(session.organizationId, request.expectedOrganizationId)) &&
    (request.expectedKiloSessionId === undefined ||
      session.kiloSessionId === request.expectedKiloSessionId)
  );
}

export type CurrentSessionsAccessRequest = {
  env: Pick<Env, 'HYPERDRIVE'>;
  kiloUserId: string;
  cloudAgentSessionIds: readonly string[];
  expectedOrganizationId?: string | null;
};

type AccessibleSessionEntry = {
  cloudAgentSessionId: string;
  session: AccessibleCloudAgentSession;
};

/**
 * Resolves a page of Cloud Agent session access checks on one database client and enforces
 * interactive organization SSO once per unique organization. Sessions the caller cannot access,
 * or whose organization SSO policy refuses the interactive credential, are omitted; a transient
 * database or policy failure propagates so callers do not mistake it for an empty page.
 */
export async function resolveCurrentSessionsAccess(
  request: CurrentSessionsAccessRequest
): Promise<Map<string, AccessibleCloudAgentSession>> {
  const sessionIds = [...new Set(request.cloudAgentSessionIds)];
  if (sessionIds.length === 0) return new Map();

  const sessions = await (async (): Promise<Array<AccessibleCloudAgentSession | null>> => {
    try {
      const db = getWorkerDb(request.env.HYPERDRIVE.connectionString);
      return await queryAccessibleCloudAgentSessions(
        db,
        sessionIds.map(cloudAgentSessionId => ({
          kiloUserId: request.kiloUserId,
          cloudAgentSessionId,
          ...(request.expectedOrganizationId === undefined
            ? {}
            : { expectedOrganizationId: request.expectedOrganizationId }),
        }))
      );
    } catch (error) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session access is temporarily unavailable',
        cause: error,
      });
    }
  })();

  const accessible: AccessibleSessionEntry[] = [];
  sessionIds.forEach((cloudAgentSessionId, index) => {
    const session = sessions[index];
    if (
      session !== null &&
      session !== undefined &&
      matchesExpectedSession(session, {
        expectedOrganizationId: request.expectedOrganizationId,
      })
    ) {
      accessible.push({ cloudAgentSessionId, session });
    }
  });

  const organizationIds = [
    ...new Set(
      accessible
        .map(entry =>
          entry.session.organizationId === null
            ? null
            : canonicalOrganizationId(entry.session.organizationId)
        )
        .filter((organizationId): organizationId is string => organizationId !== null)
    ),
  ];
  let forbiddenOrganizations: Set<string> | undefined;
  if (organizationIds.length > 0) {
    const ssoResults = await Promise.allSettled(
      organizationIds.map(organizationId =>
        requireInteractiveSessionSso(request.env, organizationId)
      )
    );
    for (const [index, result] of ssoResults.entries()) {
      if (result.status === 'fulfilled') continue;
      if (result.reason instanceof TRPCError && result.reason.code === 'FORBIDDEN') {
        const organizationId = organizationIds[index];
        if (organizationId === undefined) continue;
        forbiddenOrganizations ??= new Set();
        forbiddenOrganizations.add(organizationId);
        continue;
      }
      throw result.reason;
    }
  }

  const result = new Map<string, AccessibleCloudAgentSession>();
  for (const { cloudAgentSessionId, session } of accessible) {
    if (
      session.organizationId !== null &&
      forbiddenOrganizations?.has(canonicalOrganizationId(session.organizationId)) === true
    ) {
      continue;
    }
    result.set(cloudAgentSessionId, session);
  }
  return result;
}

export async function requireCurrentSessionAccess(
  request: CurrentSessionAccessRequest
): Promise<AccessibleCloudAgentSession> {
  const validatedSessionAccess =
    request.validatedSessionAccess ??
    validatedSessionAccessCache.getStore()?.get(request.cloudAgentSessionId);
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
