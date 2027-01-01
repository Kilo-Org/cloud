import { AsyncLocalStorage } from 'node:async_hooks';
import {
  admitsSsoPolicy,
  decideOrganizationSsoPolicy,
  interactiveSsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { organizations } from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import {
  admitsInteractiveOrganizationCredential,
  buildSsoAuthoritiesByDomain,
  collectOrganizationSsoDomains,
  loadLiveDomainAuthorities,
  organizationSsoAuthorityRowsSql,
  organizationSsoDomainsSql,
} from '@kilocode/worker-utils/organization-sso';
import { eq, inArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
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

const parentOrganizations = alias(organizations, 'interactive_sso_policy_parent_organizations');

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
  const { sso } = state;
  const canonicalOrganizationId = organizationId.toLowerCase();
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
      admitted = await admitsInteractiveOrganizationCredential(interactiveSsoPolicyDb(source), {
        organizationId,
        ...interactiveOrganizationSsoProof(sso),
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

type BatchedInteractiveSsoCheck = { organizationId: string; check: Promise<void> };

/**
 * Evaluates several uncached organizations in one batched read, registering each organization's
 * check as in flight so concurrent callers coalesce on it. The caller owns cleanup of the
 * registered entries once the checks settle.
 */
function createBatchedInteractiveSsoChecks(
  source: Pick<Env, 'HYPERDRIVE'> | InteractiveSsoPolicyDb,
  state: InteractiveSsoRequestState,
  organizationIds: readonly string[]
): BatchedInteractiveSsoCheck[] {
  const batch = (async () => {
    try {
      const db = interactiveSsoPolicyDb(source);
      const rows = await db
        .select({
          id: organizations.id,
          deletedAt: organizations.deleted_at,
          domains: organizationSsoDomainsSql(organizations.id),
          parentOrganizationId: organizations.parent_organization_id,
          parentId: parentOrganizations.id,
          parentDeletedAt: parentOrganizations.deleted_at,
          parentDomains: organizationSsoDomainsSql(parentOrganizations.id),
          parentParentOrganizationId: parentOrganizations.parent_organization_id,
          workosOrganizationId: organizations.external_org_id,
          parentWorkosOrganizationId: parentOrganizations.external_org_id,
          domainAuthorities: organizationSsoAuthorityRowsSql(organizations.id),
        })
        .from(organizations)
        .leftJoin(
          parentOrganizations,
          eq(organizations.parent_organization_id, parentOrganizations.id)
        )
        .where(inArray(organizations.id, [...organizationIds]));

      const preloadedAuthorities = rows.every(row => row.domainAuthorities !== undefined);
      const { normalizedDomains, edgeNormalizedDomains } = collectOrganizationSsoDomains(rows);
      const fallbackDomains = preloadedAuthorities ? edgeNormalizedDomains : normalizedDomains;
      const fallbackRows =
        fallbackDomains.size > 0 ? await loadLiveDomainAuthorities(db, [...fallbackDomains]) : [];
      const authoritiesByDomain = buildSsoAuthoritiesByDomain(
        preloadedAuthorities ? rows : [],
        normalizedDomains,
        fallbackRows
      );
      const policyInput = {
        organizationsById: new Map(rows.map(row => [row.id, row])),
        authoritiesByDomain,
      };
      const proof = interactiveSsoProof({
        amr: state.sso.amr,
        tokenOrganizationId: state.sso.tokenOrganizationId,
        workosOrganizationId: state.sso.ssoOrganizationId,
      });
      const admitted = new Set<string>();
      for (const organizationId of organizationIds) {
        const policy = decideOrganizationSsoPolicy(policyInput, organizationId);
        if (admitsSsoPolicy(policy, proof)) admitted.add(organizationId);
      }
      return { admitted, error: null as unknown };
    } catch (error) {
      return { admitted: new Set<string>(), error };
    }
  })();

  return organizationIds.map(organizationId => {
    const check = batch.then(result => {
      if (result.error !== null) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Organization SSO policy is unavailable',
          cause: result.error,
        });
      }
      if (!result.admitted.has(organizationId)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'This organization requires SSO sign-in',
        });
      }
      state.admittedOrganizationIds.add(organizationId);
    });
    state.inFlightChecks.set(organizationId, check);
    return { organizationId, check };
  });
}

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
      : organizationId.toLowerCase();
  });
  const organizationIds = [
    ...new Set(canonicalOrganizationIds.filter((id): id is string => id !== null)),
  ];
  if (organizationIds.length === 0) return items;

  const { sso } = state;
  const pendingOrganizationIds: string[] = [];
  const checks: BatchedInteractiveSsoCheck[] = [];
  for (const organizationId of organizationIds) {
    if (
      (sso.admittedOrganizationId !== undefined &&
        sso.admittedOrganizationId.toLowerCase() === organizationId) ||
      state.admittedOrganizationIds.has(organizationId)
    ) {
      continue;
    }
    const inFlight = state.inFlightChecks.get(organizationId);
    if (inFlight !== undefined) {
      checks.push({ organizationId, check: inFlight });
      continue;
    }
    pendingOrganizationIds.push(organizationId);
  }

  const refused = new Set<string>();
  let batchedChecks: BatchedInteractiveSsoCheck[] | undefined;
  try {
    if (pendingOrganizationIds.length === 1 && pendingOrganizationIds[0] !== undefined) {
      const organizationId = pendingOrganizationIds[0];
      checks.push({
        organizationId,
        check: requireInteractiveSessionSso(source, organizationId),
      });
    } else if (pendingOrganizationIds.length > 1) {
      batchedChecks = createBatchedInteractiveSsoChecks(source, state, pendingOrganizationIds);
      checks.push(...batchedChecks);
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
  } finally {
    if (batchedChecks !== undefined) {
      for (const { organizationId, check } of batchedChecks) {
        if (state.inFlightChecks.get(organizationId) === check) {
          state.inFlightChecks.delete(organizationId);
        }
      }
    }
  }

  if (refused.size === 0) return items;
  return items.filter((_, index) => {
    const organizationId = canonicalOrganizationIds[index];
    return organizationId === null || organizationId === undefined || !refused.has(organizationId);
  });
}
