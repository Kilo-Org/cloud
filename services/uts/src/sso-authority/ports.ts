import { WORKER_ATTEMPT_TIMEOUT_MS } from '@kilocode/worker-utils/sts-sender';
import { WEB_POST_DEFAULT_TIMEOUT_MS } from '../web-internal';
import type {
  SsoEnforcement,
  UtsOrgServiceAccountCreateRequest,
  UtsOrgServiceAccountCreateResponse,
  UtsOrgsListItem,
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSignInAdmission,
  UtsSsoMisconfiguredReason,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';

/**
 * The organization SSO authority UTS asks Web for (design 5.2, Option 1): the app organization
 * whose policy applies, its WorkOS organization, its connections and its verified domains. UTS
 * holds no SSO mirror, so every cold login, grant binding and consent pick reads it here.
 */
export type SsoAuthorityOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * When true, `stsSsoAuthority` may short-circuit a `kind: 'domain'` lookup to `not_found` using
   * its short-TTL per-isolate SSO domain membership set. Only personal-grant and PAT lookup
   * callers opt in; interactive sign-in always resolves live.
   */
  allowCachedDomainMiss?: boolean;
};

export type SsoAuthority = (
  input: UtsSsoResolveRequest,
  options?: SsoAuthorityOptions
) => Promise<UtsSsoResolveResponse>;

/**
 * How long one live authority port call may run: a cold STS token mint bounded by its attempt
 * timeout plus `postWeb`'s HTTP timeout. Callers that budget for an authority phase count this
 * whole bound, not only the Web request's timeout.
 */
export const AUTHORITY_CALL_DEADLINE_MS = WORKER_ATTEMPT_TIMEOUT_MS + WEB_POST_DEFAULT_TIMEOUT_MS;

/** The organizations a Web account acts in, as the consent picker needs them. */
export type OrgsDirectory = (input: UtsOrgsListRequest) => Promise<UtsOrgsListResponse>;

/**
 * Creates an organization Service Account inline during OAuth 2.1 consent approval. The
 * `idempotencyKey` is retry-invariant and travels in the `Idempotency-Key` header, never in the
 * strict JSON request body.
 */
export type ServiceAccountCreator = (
  input: UtsOrgServiceAccountCreateRequest & { idempotencyKey: string }
) => Promise<UtsOrgServiceAccountCreateResponse>;

/**
 * Whether an imported account may complete a WorkOS sign-in for one organization, as the explicit
 * verdict Web answers: `member` holds an active membership, `invited` holds a live, unexpired
 * WorkOS restoration invitation newer than any removal tombstone so the browser can reach
 * `/users/accept-invite/[token]`, `denied` refuses it outright, and `unavailable` refuses and
 * retries.
 */
export type SignInOrgAdmissionResult =
  | { kind: Exclude<UtsSignInAdmission, 'unavailable'>; authorityVersion?: number }
  | { kind: 'unavailable' };

export type SignInOrgAdmission = (input: {
  appUserId: string;
  appOrganizationId: string;
}) => Promise<SignInOrgAdmissionResult>;

/**
 * One normalized answer. `ok` carries the whole authority so a caller binds a session without a
 * second call; `absent` is a provider or policy fact that does not exist (never an error);
 * `misconfigured` is a state the app refuses to apply, with its fixed reason; `unavailable` means
 * the live read failed, so an authority-gated action must refuse rather than fail open.
 */
export type OrgAuthority =
  | {
      kind: 'ok';
      appOrganizationId: string;
      orgName: string;
      workosOrganizationId: string;
      workosConnectionIds: readonly string[];
      workosConnectionId: string | null;
      verifiedDomains: readonly string[];
      enforcement: SsoEnforcement;
      organizationAuthorityVersion?: number;
    }
  | { kind: 'absent' }
  | { kind: 'misconfigured'; reason: UtsSsoMisconfiguredReason }
  | { kind: 'unavailable' };

/**
 * Whether an organization authority requires SSO: an `ok` answer whose policy requires it, or a
 * `misconfigured` one, which only a required policy the authority cannot apply produces. A
 * misconfigured authority fails closed; unavailable, absent and non-required policies do not.
 */
export function requiresSsoAuthority(
  authority: OrgAuthority
): authority is Extract<OrgAuthority, { kind: 'ok' } | { kind: 'misconfigured' }> {
  if (authority.kind === 'misconfigured') return true;
  return authority.kind === 'ok' && authority.enforcement === 'required';
}

/** One organization the account acts in, as the consent picker offers it. */
export type OrgsList =
  | { kind: 'ok'; organizations: readonly UtsOrgsListItem[]; authorityVersion?: number }
  | { kind: 'absent' }
  | { kind: 'unavailable' };

/** The one membership a single-organization check needs, asked for by its id. */
export type OrgMembership =
  | { kind: 'ok'; organization: UtsOrgsListItem; authorityVersion?: number }
  | { kind: 'absent'; authorityVersion?: number }
  | { kind: 'unavailable' };

/** The ports one authority read needs: Web's organization list and its SSO resolution. */
export type AuthorityPorts = { orgs: OrgsDirectory; sso: SsoAuthority };

/**
 * The WorkOS authority a member's answer carries. `not_checked` means the read did not ask for it
 * (an optional or off policy with no proof-carrying scope); `absent` means it asked and Web holds
 * no authority for the organization. Only the first may skip the proof comparison.
 */
export type OrgSsoAuthority = OrgAuthority | { kind: 'not_checked' };

/**
 * What the live read answers about one account in one organization: the membership with the role
 * and enforcement it confers, and, where the organization requires SSO or the caller's scope asks
 * for it, its live authority for the proof comparison. `unavailable` is a failed read: an
 * authority-gated action refuses and retries, never fails open.
 */
export type OrgAuthorityAnswer =
  | {
      kind: 'member';
      organization: UtsOrgsListItem;
      sso: OrgSsoAuthority;
      authorityVersion?: number;
    }
  | { kind: 'not_member'; authorityVersion?: number }
  | { kind: 'unavailable' };

/**
 * The normalized SSO authority of a Web answer. `retry` is a failure, never an absence: a caller
 * that cannot tell refuses. A refusal by policy logs only its fixed reason, so no address, domain
 * or organization id reaches a log line.
 */
export function orgAuthorityOf(response: UtsSsoResolveResponse): OrgAuthority {
  switch (response.outcome) {
    case 'ok':
      return {
        kind: 'ok',
        appOrganizationId: response.appOrganizationId,
        orgName: response.orgName,
        workosOrganizationId: response.workosOrganizationId,
        workosConnectionIds: response.workosConnectionIds,
        workosConnectionId: response.workosConnectionId,
        verifiedDomains: response.verifiedDomains,
        enforcement: response.enforcement,
        ...(response.organization_authority_version === undefined
          ? {}
          : { organizationAuthorityVersion: response.organization_authority_version }),
      };
    case 'not_found':
      return { kind: 'absent' };
    case 'misconfigured':
      return { kind: 'misconfigured', reason: response.reason };
    case 'retry':
      return { kind: 'unavailable' };
  }
}

/** The normalized organization list of a Web answer. */
export function orgsListOf(response: UtsOrgsListResponse): OrgsList {
  switch (response.outcome) {
    case 'ok':
      return {
        kind: 'ok',
        organizations: response.organizations,
        ...(response.authority_version === undefined
          ? {}
          : { authorityVersion: response.authority_version }),
      };
    case 'not_found':
      return { kind: 'absent' };
    case 'retry':
      return { kind: 'unavailable' };
  }
}

/**
 * The membership `accountId` holds in `orgId`, read live from Web's list for that one
 * organization. A check that names its organization asks Web to answer only that one, so the
 * answer's cap on a picker's list never truncates away the organization being checked.
 */
export async function orgMembershipOf(
  orgs: OrgsDirectory,
  accountId: string,
  orgId: string
): Promise<OrgMembership> {
  const listed = orgsListOf(await orgs({ appUserId: accountId, appOrganizationId: orgId }));
  if (listed.kind === 'unavailable') return { kind: 'unavailable' };
  if (listed.kind !== 'ok') return { kind: 'absent' };
  const organization = listed.organizations.find(
    item => item.id.toLowerCase() === orgId.toLowerCase()
  );
  const version =
    listed.authorityVersion === undefined ? {} : { authorityVersion: listed.authorityVersion };
  return organization === undefined
    ? { kind: 'absent', ...version }
    : { kind: 'ok', organization, ...version };
}

/** The authority of the organization policy that holds `domain`, as Web answers it. */
export async function ssoAuthorityForDomain(
  sso: SsoAuthority,
  domain: string,
  options?: SsoAuthorityOptions
): Promise<OrgAuthority> {
  const request = { kind: 'domain', domain } as const;
  return orgAuthorityOf(await (options === undefined ? sso(request) : sso(request, options)));
}

/** The authority of a WorkOS connection an identity provider named, as Web answers it. */
export async function ssoAuthorityForConnection(
  sso: SsoAuthority,
  workosConnectionId: string,
  options?: SsoAuthorityOptions
): Promise<OrgAuthority> {
  const request = { kind: 'connection', workosConnectionId } as const;
  return orgAuthorityOf(await (options === undefined ? sso(request) : sso(request, options)));
}

/**
 * The live authority of a WorkOS connection a session was minted under, or `null` when the
 * session names no connection. Callers keep their own handling for a missing target or an
 * unbound SSO port.
 */
export async function sessionSsoAuthority(
  sso: SsoAuthority,
  connection: string | null
): Promise<OrgAuthority | null> {
  return connection === null ? null : await ssoAuthorityForConnection(sso, connection);
}

/** The authority of one app organization, as Web answers it. */
export async function ssoAuthorityForOrganization(
  sso: SsoAuthority,
  appOrganizationId: string
): Promise<OrgAuthority> {
  return orgAuthorityOf(await sso({ kind: 'organization', appOrganizationId }));
}

/**
 * What a caller needs beyond the membership alone. `requireSsoAuthority` asks for the selected
 * organization's live authority even where its policy does not require SSO: a scope that always
 * carries the selected organization's WorkOS proof needs the authority to compare it against.
 */
export type OrgAuthorityOptions = { requireSsoAuthority?: boolean };

const REQUIRED_SSO_HINT_TTL_MS = 5 * 60 * 1000;
const REQUIRED_SSO_HINT_MAX_SIZE = 1024;

/**
 * Organization ids whose live membership recently reported a required SSO policy. This is only a
 * prefetch hint: it carries no membership, role, enforcement or authority answer, so every
 * authorization decision still uses the live responses. Entries expire and are evicted oldest
 * first to keep the map bounded per isolate.
 */
const requiredSsoHints = new Map<string, number>();

const requiredSsoHintKey = (orgId: string): string => orgId.toLowerCase();

/** Drops one organization's prefetch hint, e.g. after its policy stops requiring SSO. */
export function invalidateRequiredSsoHint(orgId: string): void {
  if (requiredSsoHints.delete(orgId)) return;
  const key = requiredSsoHintKey(orgId);
  if (key !== orgId) requiredSsoHints.delete(key);
}

/** Clears every required-SSO prefetch hint. */
export function resetRequiredSsoHints(): void {
  requiredSsoHints.clear();
}

function rememberRequiredSsoHint(orgId: string): void {
  if (requiredSsoHints.has(orgId)) return;
  const key = requiredSsoHintKey(orgId);
  if (requiredSsoHints.has(key)) return;
  while (requiredSsoHints.size >= REQUIRED_SSO_HINT_MAX_SIZE) {
    const oldest = requiredSsoHints.keys().next().value;
    if (oldest === undefined) break;
    requiredSsoHints.delete(oldest);
  }
  requiredSsoHints.set(key, Date.now() + REQUIRED_SSO_HINT_TTL_MS);
}

function requiredSsoHintExpiry(orgId: string): number {
  let expiresAt = requiredSsoHints.get(orgId);
  let key = orgId;
  if (expiresAt === undefined) {
    key = requiredSsoHintKey(orgId);
    if (key === orgId) return 0;
    expiresAt = requiredSsoHints.get(key);
    if (expiresAt === undefined) return 0;
  }
  if (expiresAt <= Date.now()) {
    requiredSsoHints.delete(key);
    return 0;
  }
  return expiresAt;
}

/**
 * One account's authority in one organization, read before the caller opens a transaction: the
 * membership (with its effective role) and the live authority that a stored proof must name. The
 * authority is resolved where the organization requires SSO or the caller requires it for its
 * scope. A read that cannot answer is `unavailable` — including a required authority that cannot
 * be resolved — so the caller refuses and retries instead of failing open or denying forever.
 */
export async function resolveOrgAuthority(
  ports: AuthorityPorts,
  accountId: string,
  orgId: string,
  options: OrgAuthorityOptions = {}
): Promise<OrgAuthorityAnswer> {
  const requireSsoAuthority = options.requireSsoAuthority === true;
  // A scope that always carries the organization's WorkOS proof needs the live authority
  // whatever the membership says, and a required-SSO hint predicts the same for the next read of
  // a required organization, so both reads go out together. The membership answer still decides
  // first, and a failed authority stays retryable.
  const hintExpiry = requiredSsoHintExpiry(orgId);
  let membership: OrgMembership;
  let resolvedAuthority: OrgAuthority | undefined;
  let pendingAuthority: Promise<OrgAuthority | null> | null = null;
  if (requireSsoAuthority) {
    const [membershipResult, authorityResult] = await Promise.allSettled([
      orgMembershipOf(ports.orgs, accountId, orgId),
      ssoAuthorityForOrganization(ports.sso, orgId),
    ]);
    if (membershipResult.status === 'rejected') throw membershipResult.reason;
    if (authorityResult.status === 'rejected') throw authorityResult.reason;
    membership = membershipResult.value;
    resolvedAuthority = authorityResult.value;
  } else if (hintExpiry > 0) {
    // The membership decides first, so a speculative authority failure never fails the read.
    // The failure handler stays attached while membership is in flight so a rejected read is
    // never unhandled; a failed speculative read falls back to a live read only if required.
    try {
      pendingAuthority = ports
        .sso({ kind: 'organization', appOrganizationId: orgId })
        .then(orgAuthorityOf, () => null);
    } catch {
      pendingAuthority = null;
    }
    try {
      membership = await orgMembershipOf(ports.orgs, accountId, orgId);
    } catch (error) {
      if (pendingAuthority !== null) await pendingAuthority;
      throw error;
    }
  } else {
    membership = await orgMembershipOf(ports.orgs, accountId, orgId);
  }
  if (membership.kind === 'unavailable') {
    if (pendingAuthority !== null) await pendingAuthority;
    return { kind: 'unavailable' };
  }
  const version =
    membership.authorityVersion === undefined
      ? {}
      : { authorityVersion: membership.authorityVersion };
  if (membership.kind === 'absent') {
    if (pendingAuthority !== null) await pendingAuthority;
    return { kind: 'not_member', ...version };
  }
  const { organization } = membership;
  const required = organization.ssoEnforcement === 'required';
  if (required) {
    if (hintExpiry === 0) rememberRequiredSsoHint(orgId);
  } else if (hintExpiry > 0) {
    invalidateRequiredSsoHint(orgId);
  }
  if (!required && !requireSsoAuthority) {
    if (pendingAuthority !== null) await pendingAuthority;
    return { kind: 'member', organization, sso: { kind: 'not_checked' }, ...version };
  }
  const prefetched = pendingAuthority === null ? null : await pendingAuthority;
  const sso =
    resolvedAuthority ?? prefetched ?? (await ssoAuthorityForOrganization(ports.sso, orgId));
  // A policy that requires SSO, or a scope that requires its evidence, cannot be decided without
  // a live authority: a failed read is a retryable refusal, never a terminal denial.
  if (sso.kind === 'unavailable') return { kind: 'unavailable' };
  return { kind: 'member', organization, sso, ...version };
}

/** The same read for a request that may name no organization, which needs no answer. */
export async function resolveOrgAuthorityOrNull(
  ports: AuthorityPorts,
  accountId: string,
  orgId: string | null,
  options: OrgAuthorityOptions = {}
): Promise<OrgAuthorityAnswer | null> {
  return orgId === null ? null : await resolveOrgAuthority(ports, accountId, orgId, options);
}

/**
 * Whether a stored WorkOS proof names the organization's whole authority: the organization's
 * WorkOS organization and one of the connections that serve it. The activation marker binds a flow
 * to its session to its grant locally; it is not part of the organization's authority.
 */
export function proofMatches(
  authority: OrgAuthority,
  proof: { connection: string | null; organization: string | null }
): boolean {
  return (
    authority.kind === 'ok' &&
    proof.connection !== null &&
    proof.organization !== null &&
    proof.organization === authority.workosOrganizationId &&
    authority.workosConnectionIds.includes(proof.connection)
  );
}

/** Whether a browser session's stored proof names the organization's whole authority. */
export function browserSessionProofMatches(
  authority: OrgAuthority,
  session: { ssoConnectionId: string | null; ssoOrganizationId: string | null }
): boolean {
  return proofMatches(authority, {
    connection: session.ssoConnectionId,
    organization: session.ssoOrganizationId,
  });
}
