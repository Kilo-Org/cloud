import { AsyncLocalStorage } from 'node:async_hooks';
import { getWorkerDb } from '@kilocode/db/client';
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
};

/**
 * One request's interactive SSO facts, set by the middleware around the admitted request. A
 * workload, delegated or hosted credential never sets it: its grant is its own admission.
 */
const interactiveSso = new AsyncLocalStorage<InteractiveSessionSso>();

export function currentInteractiveSessionSso(): InteractiveSessionSso | undefined {
  return interactiveSso.getStore();
}

/** Runs one admitted request with its interactive SSO facts, or plainly when it carries none. */
export function withInteractiveSessionSso<T>(
  sso: InteractiveSessionSso | undefined,
  run: () => T
): T {
  return sso === undefined ? run() : interactiveSso.run(sso, run);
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
  const sso = currentInteractiveSessionSso();
  if (sso === undefined || organizationId === null || organizationId === undefined) return;
  if (
    sso.admittedOrganizationId !== undefined &&
    sso.admittedOrganizationId.toLowerCase() === organizationId.toLowerCase()
  ) {
    return;
  }
  let admitted: boolean;
  try {
    admitted = await admitsInteractiveOrganizationCredential(
      getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 }),
      {
        organizationId,
        amr: sso.amr,
        ...(sso.tokenOrganizationId !== undefined && {
          tokenOrganizationId: sso.tokenOrganizationId,
        }),
        ...(sso.ssoOrganizationId !== undefined && {
          ssoOrganizationId: sso.ssoOrganizationId,
        }),
      }
    );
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
}
