import { AsyncLocalStorage } from 'node:async_hooks';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { TRPCError } from '@trpc/server';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import type { Env } from './types.js';

/**
 * The SSO facts of an interactive user credential whose organization the request resolves after
 * the gate: a personal token binds no organization, so the session a handler reads names the
 * organization whose live policy decides the request.
 */
export type InteractiveSessionSso = {
  amr: readonly string[] | undefined;
  /** The Kilo organization the credential binds, when it binds one. */
  tokenOrganizationId?: string;
  /** The WorkOS organization the credential signed through (`sso_org`), when it carries one. */
  ssoOrganizationId?: string;
  /**
   * The organization the request's own admission already proved, so the session check skips a
   * second read of a policy it has already answered.
   */
  admittedOrganizationId?: string;
  /**
   * The exact organization a bound legacy credential may act for; any other organization is
   * refused regardless of live policy.
   */
  strictOrganizationId?: string;
};

type InteractiveSsoRequestState = {
  sso: InteractiveSessionSso;
  /** Lowercased organizations whose live policy this request has already admitted. */
  admittedOrganizationIds: Set<string>;
  /** In-flight policy checks keyed by lowercased organization ID. */
  inFlightChecks: Map<string, Promise<void>>;
};

/**
 * One request's interactive SSO facts, set by the middleware around the admitted request. A
 * workload, delegated or hosted credential never sets it: its grant is its own admission.
 */
const interactiveSso = new AsyncLocalStorage<InteractiveSsoRequestState>();

export function currentInteractiveSessionSso(): InteractiveSessionSso | undefined {
  return interactiveSso.getStore()?.sso;
}

/** Runs one admitted request with its interactive SSO facts, or plainly when it carries none. */
export function withInteractiveSessionSso<T>(
  sso: InteractiveSessionSso | undefined,
  run: () => T
): T {
  if (sso === undefined) return run();
  const state: InteractiveSsoRequestState = {
    sso,
    admittedOrganizationIds: new Set(),
    inFlightChecks: new Map(),
  };
  return interactiveSso.run(state, run);
}

async function checkInteractiveSessionSso(
  getDb: () => Pick<WorkerDb, 'select'>,
  organizationId: string
): Promise<void> {
  const state = interactiveSso.getStore();
  if (state === undefined) return;
  const { sso } = state;
  const canonicalOrganizationId = organizationId.toLowerCase();
  if (
    sso.strictOrganizationId !== undefined &&
    sso.strictOrganizationId.toLowerCase() !== canonicalOrganizationId
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  }
  if (
    sso.admittedOrganizationId !== undefined &&
    sso.admittedOrganizationId.toLowerCase() === canonicalOrganizationId
  ) {
    return;
  }
  if (state.admittedOrganizationIds.has(canonicalOrganizationId)) return;
  const inFlight = state.inFlightChecks.get(canonicalOrganizationId);
  if (inFlight !== undefined) {
    await inFlight;
    return;
  }
  const check = (async () => {
    let admitted: boolean;
    try {
      admitted = await admitsInteractiveOrganizationCredential(getDb(), {
        organizationId,
        amr: sso.amr,
        ...(sso.tokenOrganizationId !== undefined && {
          tokenOrganizationId: sso.tokenOrganizationId,
        }),
        ...(sso.ssoOrganizationId !== undefined && {
          ssoOrganizationId: sso.ssoOrganizationId,
        }),
      });
    } catch (error) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
        cause: error,
      });
    }
    if (!admitted) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    }
    state.admittedOrganizationIds.add(canonicalOrganizationId);
  })();
  state.inFlightChecks.set(canonicalOrganizationId, check);
  try {
    await check;
  } finally {
    if (state.inFlightChecks.get(canonicalOrganizationId) === check) {
      state.inFlightChecks.delete(canonicalOrganizationId);
    }
  }
}

/**
 * The live policy decision for a session the handler resolved: an interactive user credential
 * acting for an organization answers to that organization's SSO policy unless the request's own
 * admission already did. A personal session names no organization and is left to its ownership
 * check; a non-interactive credential carries no facts and keeps its grant-based admission. A
 * failed policy read is a retryable refusal, never open.
 */
export async function requireInteractiveSessionSso(
  env: Pick<Env, 'HYPERDRIVE'>,
  organizationId: string | null | undefined
): Promise<void> {
  if (organizationId === null || organizationId === undefined) return;
  return checkInteractiveSessionSso(
    () => getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 }),
    organizationId
  );
}

/** The same live policy decision over a database client the handler already holds. */
export async function requireInteractiveSessionSsoForDb(
  db: Pick<WorkerDb, 'select'>,
  organizationId: string | null | undefined
): Promise<void> {
  if (organizationId === null || organizationId === undefined) return;
  return checkInteractiveSessionSso(() => db, organizationId);
}

/**
 * Keeps only the items of an interactive request whose organizations the live SSO policy admits.
 * Personal items stay; a refused organization's items are omitted, while a policy read failure
 * propagates so a page never silently shrinks on an outage.
 */
export async function filterInteractiveSessionSsoItems<T>(
  env: Pick<Env, 'HYPERDRIVE'>,
  items: readonly T[],
  organizationIdOf: (item: T) => string | null | undefined
): Promise<T[]> {
  if (interactiveSso.getStore() === undefined) return [...items];
  const organizationIds = [
    ...new Set(
      items
        .map(item => organizationIdOf(item))
        .filter((id): id is string => id !== null && id !== undefined)
    ),
  ];
  if (organizationIds.length === 0) return [...items];
  const forbiddenOrganizations = new Set<string>();
  const results = await Promise.allSettled(
    organizationIds.map(organizationId => requireInteractiveSessionSso(env, organizationId))
  );
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') continue;
    if (result.reason instanceof TRPCError && result.reason.code === 'FORBIDDEN') {
      const organizationId = organizationIds[index];
      if (organizationId !== undefined) {
        forbiddenOrganizations.add(organizationId.toLowerCase());
      }
      continue;
    }
    throw result.reason;
  }
  return items.filter(item => {
    const organizationId = organizationIdOf(item);
    return (
      organizationId === null ||
      organizationId === undefined ||
      !forbiddenOrganizations.has(organizationId.toLowerCase())
    );
  });
}
