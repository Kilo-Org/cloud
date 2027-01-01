import {
  KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES,
  KILO_EXTENSION_ORG_AGENT_SCOPES,
  THIRD_PARTY_CLIENTS,
  UTS_PREREGISTERED_THIRD_PARTY_SCOPES,
  type UtsOrgRole,
  type UtsScopeEntry,
  isPersonalRuntimeControlScope,
  isPreregisteredThirdPartyClientId,
  orgMemberRoleAllowsScope,
  utsScopeEntry,
  workflowScopeEligible,
} from '@kilocode/uts-contracts';

/**
 * Looks a scope up in the scope registry. The OAuth endpoints take it as a dependency: the
 * deployed Worker passes `utsScopeEntry` (`UTS_SCOPE_REGISTRY`); the runtime tests add fixture
 * scopes for their own flows.
 */
export type ScopeRegistry = (scope: string) => UtsScopeEntry | null;

/**
 * Whether `scopes` is the current or the previous extension organization Cloud Agent scope set,
 * in canonical order. The previous set stays accepted during rollout so already-installed
 * extension builds can authorize an organization until they update.
 */
export function isExtensionOrgAgentScopeSet(scopes: readonly string[]): boolean {
  return [KILO_EXTENSION_ORG_AGENT_SCOPES, KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES].some(
    allowed =>
      scopes.length === allowed.length && allowed.every((scope, index) => scopes[index] === scope)
  );
}

export function roleAllowsScope(entry: UtsScopeEntry, role: UtsOrgRole | null): boolean {
  const { subjects } = entry;
  return (
    subjects.kind !== 'org_member' ||
    subjects.roles === 'any' ||
    orgMemberRoleAllowsScope(entry, role)
  );
}

/** The client of an OAuth request, as the registry's `allowedClients` names it. */
export type MintClient = {
  kind: 'first_party' | 'confidential_web' | 'third_party';
  clientId: string;
};

/**
 * Whether `client` may hold `scope` through a grant: a first-party client must be named in the
 * entry's `allowedClients`, and a third-party client must be named through `THIRD_PARTY_CLIENTS`
 * with a third-party-safe entry. A pre-registered third-party client additionally holds only the
 * scopes in `UTS_PREREGISTERED_THIRD_PARTY_SCOPES`.
 */
export function clientAllowsScope(
  entry: UtsScopeEntry,
  scope: string,
  client: MintClient
): boolean {
  const preregistered =
    client.kind === 'third_party' && isPreregisteredThirdPartyClientId(client.clientId);
  if (preregistered && !UTS_PREREGISTERED_THIRD_PARTY_SCOPES.some(allowed => allowed === scope)) {
    return false;
  }
  return client.kind === 'third_party'
    ? entry.thirdPartySafe && entry.allowedClients.includes(THIRD_PARTY_CLIENTS)
    : entry.allowedClients.includes(client.clientId);
}

/**
 * The first of `scopes` that `client` may not hold through a grant, or null when it may hold every
 * one (design 5.3, 5.9): a scope the registry does not list; a scope only the broker exchange
 * mints (`issuance: 'token_exchange'`); for a first-party client, a scope whose `allowedClients`
 * does not name it; for a third-party client, a scope that is not third-party-safe or does not
 * allow `third_party`. The authorization endpoint answers `invalid_scope` before the hand-off, so
 * a code or grant only ever holds scopes its client may hold; the token endpoint checks the
 * requested scopes before its statement and the minted scopes before signing.
 */
export function clientScopeRefusal(
  scopes: readonly string[],
  client: MintClient,
  registry: ScopeRegistry
): string | null {
  for (const scope of scopes) {
    const entry = registry(scope);
    if (entry === null || entry.issuance !== 'grant') return scope;
    if (!clientAllowsScope(entry, scope, client)) return scope;
  }
  return null;
}

/**
 * Whether any of `scopes` is minted only from a live browser session (design 5.3): a scope behind
 * a passkey step-up, a staff-only scope such as the credential-recovery clear, or a personal
 * runtime control. A web BFF session mints such a scope only through
 * `POST /account/browser-sessions/token`; `/authorize`, the `kilo-web` code exchange and the
 * legacy bridge refuse it before any code is stored, consumed or a handle rotated.
 */
export function needsPerSessionMint(scopes: readonly string[], registry: ScopeRegistry): boolean {
  return scopes.some(scope => {
    const entry = registry(scope);
    return (
      isPersonalRuntimeControlScope(scope) ||
      entry?.stepUp === true ||
      entry?.subjects.kind === 'staff'
    );
  });
}

/**
 * What the scope registry (`UTS_SCOPE_REGISTRY` in `@kilocode/uts-contracts`, design 5.3) allows
 * for a long-lived credential: a PAT or an org bot key carries one registered, PAT-eligible scope.
 * A scope that only members of one organization can hold needs the credential bound to an
 * organization. `test/repo/scope-registry.test.ts` keeps staff, step-up and privileged scopes out
 * of PATs, so no such scope reaches this check as eligible.
 */
export type CredentialScopeCheck =
  | { status: 'allowed' }
  | { status: 'unknown_scope' }
  | { status: 'not_pat_eligible' }
  | { status: 'not_bot_key_eligible' }
  | { status: 'org_required' }
  | { status: 'org_forbidden' };

/**
 * Whether a long-lived credential may carry `scope`. A PAT and an org bot key share the
 * `patEligible` rule; a scope may additionally refuse bot keys (`botKeyEligible: false`), because a
 * bot key names an organization and no user. `kind` defaults to `pat` for the create statements
 * that predate that distinction.
 */
export function credentialScopeCheck(
  scope: string,
  orgId: string | null,
  kind: 'pat' | 'bot_key' = 'pat'
): CredentialScopeCheck {
  const entry = utsScopeEntry(scope);
  if (entry === null) return { status: 'unknown_scope' };
  if (!entry.patEligible) return { status: 'not_pat_eligible' };
  if (kind === 'bot_key' && entry.botKeyEligible === false)
    return { status: 'not_bot_key_eligible' };
  if (orgId !== null && entry.accountOnly === true) return { status: 'org_forbidden' };
  if (entry.subjects.kind === 'org_member' && orgId === null) return { status: 'org_required' };
  return { status: 'allowed' };
}

/**
 * The first of `scopes` that cannot be minted for the bound organization, or null when every scope
 * can: a scope whose registry entry needs the `org` claim (`requiresOrgClaim`) when no organization
 * is bound (`orgId` null), or a scope limited to listed membership roles (`subjects.roles`) when
 * the subject's role in that organization (`orgRole`) is not one of them. The TypeScript checks
 * refuse a role outside the list before they write anything (`roleAllowsScopes` in
 * `src/grants/refresh-queries.ts` mirrors the registry); the authorization endpoint checks the
 * organization before it stores a code, and the token endpoint checks both again before it
 * signs, so a token for an organization scope always names an organization in which its subject
 * holds an allowed role.
 */
export function orgScopeRefusal(
  scopes: readonly string[],
  orgId: string | null,
  orgRole: UtsOrgRole | null | undefined,
  registry: ScopeRegistry
): string | null {
  for (const scope of scopes) {
    const entry = registry(scope);
    if (entry === null) return scope;
    if (orgId === null ? entry.requiresOrgClaim : entry.forbidsOrgClaim === true) return scope;
    if (orgRole !== undefined && !roleAllowsScope(entry, orgRole)) return scope;
  }
  return null;
}

/**
 * The first of `scopes` a durable workflow grant (`workflow-grants.ts`) may not hold, or null when
 * it may hold every one: a scope the registry does not list; one that changes credentials, needs a
 * passkey step-up, is privileged, is staff-only or belongs to the UTS account API (an unattended
 * grant must never mint those); one that needs an organization when the grant names none; one
 * that is account-only or forbids an organization binding when the grant names an organization;
 * and one that is neither `delegable` nor a first-party scope `kilo-web` may hold through a grant.
 */
export function workflowGrantScopeRefusal(
  scopes: readonly string[],
  orgId: string | null,
  registry: ScopeRegistry
): string | null {
  for (const scope of scopes) {
    const entry = registry(scope);
    if (entry === null || !workflowScopeEligible(scope, entry)) return scope;
    if (
      orgScopeRefusal([scope], orgId, undefined, registry) !== null ||
      accountOnlyRefusal([scope], orgId, registry) !== null
    ) {
      return scope;
    }
  }
  return null;
}

/**
 * The first of `scopes` that is account-only when `orgId` names an organization, or null:
 * `/authorize` refuses to store a code for it, and the signing policy refuses to sign a mint
 * that still carries one, so no token for an account-only scope ever names an organization.
 */
export function accountOnlyRefusal(
  scopes: readonly string[],
  orgId: string | null,
  registry: ScopeRegistry
): string | null {
  if (orgId === null) return null;
  for (const scope of scopes) {
    if (registry(scope)?.accountOnly === true) return scope;
  }
  return null;
}
