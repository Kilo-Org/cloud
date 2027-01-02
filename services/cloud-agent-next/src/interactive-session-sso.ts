import { AsyncLocalStorage } from 'node:async_hooks';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { TRPCError } from '@trpc/server';
import {
  admitsInteractiveOrganizationCredential,
  admitsInteractiveOrganizationCredentials,
} from '@kilocode/worker-utils/organization-sso';
import * as orgId from './shared/organization-id.js';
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
};

export function interactiveOrganizationSsoProof(source: {
  amr?: readonly string[];
  org?: string;
  sso_org?: string;
  tokenOrganizationId?: string;
  ssoOrganizationId?: string;
}) {
  const tokenOrganizationId = source.tokenOrganizationId ?? source.org;
  const ssoOrganizationId = source.ssoOrganizationId ?? source.sso_org;
  return {
    amr: source.amr,
    ...(tokenOrganizationId !== undefined && { tokenOrganizationId }),
    ...(ssoOrganizationId !== undefined && { ssoOrganizationId }),
  };
}

export function interactiveOrganizationSsoDb(connectionString: string) {
  return getWorkerDb(connectionString, { statement_timeout: 2_000 });
}

type InteractiveSsoPolicyDb = Pick<WorkerDb, 'select'>;

function interactiveSsoPolicyDb(
  source: Pick<Env, 'HYPERDRIVE'> | InteractiveSsoPolicyDb
): InteractiveSsoPolicyDb {
  return 'HYPERDRIVE' in source
    ? interactiveOrganizationSsoDb(source.HYPERDRIVE.connectionString)
    : source;
}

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

function isInteractiveOrganizationAdmitted(
  state: InteractiveSsoRequestState,
  canonicalOrganizationId: string
): boolean {
  const { sso } = state;
  return (
    (sso.admittedOrganizationId !== undefined &&
      orgId.sameOrganizationId(sso.admittedOrganizationId, canonicalOrganizationId)) ||
    state.admittedOrganizationIds.has(canonicalOrganizationId)
  );
}

function registerInteractiveSsoCheck(
  state: InteractiveSsoRequestState,
  canonicalOrganizationId: string,
  evaluate: () => Promise<boolean>
): Promise<void> {
  const check = (async () => {
    let admitted: boolean;
    try {
      admitted = await evaluate();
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
  const cleanup = () => {
    if (state.inFlightChecks.get(canonicalOrganizationId) === check) {
      state.inFlightChecks.delete(canonicalOrganizationId);
    }
  };
  void check.then(cleanup, cleanup);
  return check;
}

/**
 * The live policy decision for a session the handler resolved: an interactive user credential
 * acting for an organization answers to that organization's SSO policy unless the request's own
 * admission already did. A personal session names no organization and is left to its ownership
 * check; a non-interactive credential carries no facts and keeps its grant-based admission. A
 * failed policy read is a retryable refusal, never open.
 */
export async function requireInteractiveSessionSso(
  source: Pick<Env, 'HYPERDRIVE'> | InteractiveSsoPolicyDb,
  organizationId: string | null | undefined
): Promise<void> {
  const state = interactiveSso.getStore();
  if (state === undefined || organizationId === null || organizationId === undefined) return;
  const canonicalOrganizationId = orgId.canonicalOrganizationId(organizationId);
  if (isInteractiveOrganizationAdmitted(state, canonicalOrganizationId)) return;
  const inFlight = state.inFlightChecks.get(canonicalOrganizationId);
  if (inFlight !== undefined) {
    await inFlight;
    return;
  }
  await registerInteractiveSsoCheck(state, canonicalOrganizationId, () =>
    admitsInteractiveOrganizationCredential(interactiveSsoPolicyDb(source), {
      organizationId,
      ...interactiveOrganizationSsoProof(state.sso),
    })
  );
}

type BatchedInteractiveSsoCheck = { organizationId: string; check: Promise<void> };

/**
 * Keeps the items whose organization the request's interactive credential may act for. An item
 * with no organization is personal and stays; an organization whose live policy refuses the
 * credential is omitted; an unavailable policy read still refuses the whole request.
 */
export async function filterInteractiveSessionSso<T>(
  source: Pick<Env, 'HYPERDRIVE'> | InteractiveSsoPolicyDb,
  items: T[],
  organizationIdOf: (item: T) => string | null | undefined
): Promise<T[]> {
  const state = interactiveSso.getStore();
  if (state === undefined || items.length === 0) return items;
  const canonicalOrganizationIds = items.map(item => {
    const organizationId = organizationIdOf(item);
    return organizationId === null || organizationId === undefined
      ? null
      : orgId.canonicalOrganizationId(organizationId);
  });
  const organizationIds = [
    ...new Set(canonicalOrganizationIds.filter((id): id is string => id !== null)),
  ];
  if (organizationIds.length === 0) return items;

  const pendingOrganizationIds: string[] = [];
  const checks: BatchedInteractiveSsoCheck[] = [];
  for (const organizationId of organizationIds) {
    if (isInteractiveOrganizationAdmitted(state, organizationId)) continue;
    const inFlight = state.inFlightChecks.get(organizationId);
    if (inFlight !== undefined) {
      checks.push({ organizationId, check: inFlight });
      continue;
    }
    pendingOrganizationIds.push(organizationId);
  }

  const refused = new Set<string>();
  if (pendingOrganizationIds.length === 1 && pendingOrganizationIds[0] !== undefined) {
    const organizationId = pendingOrganizationIds[0];
    checks.push({
      organizationId,
      check: requireInteractiveSessionSso(source, organizationId),
    });
  } else if (pendingOrganizationIds.length > 1) {
    const batch = (async () => {
      try {
        const admitted = await admitsInteractiveOrganizationCredentials(
          interactiveSsoPolicyDb(source),
          {
            organizationIds: pendingOrganizationIds,
            ...interactiveOrganizationSsoProof(state.sso),
          }
        );
        return { admitted, error: null as unknown };
      } catch (error) {
        return { admitted: new Map<string, boolean>(), error };
      }
    })();
    for (const organizationId of pendingOrganizationIds) {
      const check = registerInteractiveSsoCheck(state, organizationId, async () => {
        const result = await batch;
        if (result.error !== null) throw result.error;
        return result.admitted.get(organizationId) === true;
      });
      checks.push({ organizationId, check });
    }
  }

  const results = await Promise.allSettled(checks.map(entry => entry.check));
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') continue;
    if (result.reason instanceof TRPCError && result.reason.code === 'FORBIDDEN') {
      const organizationId = checks[index]?.organizationId;
      if (organizationId !== undefined) refused.add(organizationId);
      continue;
    }
    throw result.reason;
  }

  if (refused.size === 0) return items;
  return items.filter((_, index) => {
    const organizationId = canonicalOrganizationIds[index];
    return organizationId === null || organizationId === undefined || !refused.has(organizationId);
  });
}
