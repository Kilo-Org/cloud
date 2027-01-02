import { KILO_TRPC_PROCEDURE_POLICIES } from '@kilocode/uts-contracts';
import type { TrpcProcedurePolicy } from '@kilocode/uts-contracts';
import { EXTENSION_UTS_SCOPES, isExtensionUtsScope } from './uts-scopes';
import type { ExtensionUtsScope } from './uts-scopes';
import { utsOrgAccessToken } from './uts-org-session';
import { utsAccessToken } from './uts-session';
import type { UtsAccount } from './uts-session';
import type { UtsTarget } from './uts-target';

/**
 * The signed-in account as the panel shows and keys it: a display address and the credential
 * identity, never a bearer (`auth.identity` is the grant id, not a token).
 */
export interface SignedInAccount {
  readonly email: string | undefined;
  readonly identity: string;
}

/**
 * What the shipped panel needs from its account: the origin every product request goes to, a
 * stable identity for cache keys, and a way to get the access token one receiver checks.
 */
export interface AccountCredential {
  /** The product origin. A UTS session pins it to the selected target's Kilo API resource. */
  readonly apiBaseUrl: string;
  readonly identity: string;
  /**
   * One token for the receiver the call reaches. A selected organization's procedure names its
   * path, which selects that organization's grant instead of the personal one.
   */
  readonly tokenFor: (scope: ExtensionUtsScope, path?: string) => Promise<string>;
}

const procedurePolicy = (path: string): TrpcProcedurePolicy | undefined =>
  Object.hasOwn(KILO_TRPC_PROCEDURE_POLICIES, path)
    ? KILO_TRPC_PROCEDURE_POLICIES[path]
    : undefined;

/** The path a selected organization's session stream ticket request names for its token. */
export const ORGANIZATION_STREAM_TICKET_PATH = 'organizations.cloudAgentNext.streamTicket';

/** Whether a call must carry the selected organization's grant instead of the personal one. */
export const isOrganizationProcedure = (path: string | undefined): boolean =>
  path !== undefined &&
  (path.startsWith('organizations.cloudAgentNext.') ||
    procedurePolicy(path)?.utsOrganizationBound === true);

/**
 * The UTS credential of one confirmed grant. The grant id is part of the cache identity, so a
 * sign-in as another account can never reuse the previous account's caches, and a token request
 * made by a stale caller is refused instead of answering with the current account's bearer.
 */
// eslint-disable-next-line max-params -- target, account, abort signal and the selected organization are separate inputs
export const utsCredential = (
  target: UtsTarget,
  account: UtsAccount,
  signal?: AbortSignal,
  organization?: { readonly account: UtsAccount; readonly organizationId: string }
): AccountCredential => ({
  apiBaseUrl: target.apiBaseUrl,
  identity: `uts:${account.grantId}`,
  tokenFor: (scope, path) => {
    const controller = signal ?? new AbortController().signal;
    return organization !== undefined && isOrganizationProcedure(path)
      ? utsOrgAccessToken(
          target,
          account.subject,
          organization.organizationId,
          scope,
          organization.account,
          controller
        )
      : utsAccessToken(target, scope, { account, signal: controller });
  },
});

const extensionScopeForPolicy = (
  policy: TrpcProcedurePolicy | undefined
): ExtensionUtsScope | undefined => {
  if (policy === undefined) {
    return undefined;
  }
  if (isExtensionUtsScope(policy.uts)) {
    return policy.uts;
  }
  if (policy.utsAlternate !== undefined && isExtensionUtsScope(policy.utsAlternate)) {
    return policy.utsAlternate;
  }
  return undefined;
};

/**
 * The scope a tRPC Cloud Agent procedure needs, from the shared procedure policy table. Procedures
 * without an extension scope are mutations and take the write scope; the server enforces the same
 * split and refuses a procedure outside its policy.
 */
export function cloudAgentScopeFor(path: string): ExtensionUtsScope {
  if (path.startsWith('modelPreferences.')) {
    return EXTENSION_UTS_SCOPES.cloudAgentWrite;
  }
  return extensionScopeForPolicy(procedurePolicy(path)) ?? EXTENSION_UTS_SCOPES.cloudAgentWrite;
}

/** The scope of one `/api/trpc` procedure the extension calls. */
export function trpcScopeFor(path: string): ExtensionUtsScope {
  return (
    extensionScopeForPolicy(procedurePolicy(path)) ??
    (path.startsWith('modelPreferences.')
      ? EXTENSION_UTS_SCOPES.modelPreferencesRead
      : EXTENSION_UTS_SCOPES.cloudAgentWrite)
  );
}
