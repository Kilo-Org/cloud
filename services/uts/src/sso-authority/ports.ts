import type {
  SsoEnforcement,
  UtsOrgsListItem,
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSsoMisconfiguredReason,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';

/**
 * The organization SSO authority UTS asks Web for (design 5.2, Option 1): the app organization
 * whose policy applies, its WorkOS organization, its connections and its verified domains. UTS
 * holds no SSO mirror, so every cold login, grant binding and consent pick reads it here.
 */
export type SsoAuthority = (input: UtsSsoResolveRequest) => Promise<UtsSsoResolveResponse>;

/** The organizations a Web account acts in, as the consent picker needs them. */
export type OrgsDirectory = (input: UtsOrgsListRequest) => Promise<UtsOrgsListResponse>;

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
    }
  | { kind: 'absent' }
  | { kind: 'misconfigured'; reason: UtsSsoMisconfiguredReason }
  | { kind: 'unavailable' };

/** One organization the account acts in, as the consent picker offers it. */
export type OrgsList =
  | { kind: 'ok'; organizations: readonly UtsOrgsListItem[] }
  | { kind: 'absent' }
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
      return { kind: 'ok', organizations: response.organizations };
    case 'not_found':
      return { kind: 'absent' };
    case 'retry':
      return { kind: 'unavailable' };
  }
}

/** The authority of the organization policy that holds `domain`, as Web answers it. */
export async function ssoAuthorityForDomain(
  sso: SsoAuthority,
  domain: string
): Promise<OrgAuthority> {
  return orgAuthorityOf(await sso({ kind: 'domain', domain }));
}

/** The authority of a WorkOS connection an identity provider named, as Web answers it. */
export async function ssoAuthorityForConnection(
  sso: SsoAuthority,
  workosConnectionId: string
): Promise<OrgAuthority> {
  return orgAuthorityOf(await sso({ kind: 'connection', workosConnectionId }));
}

/** The authority of one app organization, as Web answers it. */
export async function ssoAuthorityForOrganization(
  sso: SsoAuthority,
  appOrganizationId: string
): Promise<OrgAuthority> {
  return orgAuthorityOf(await sso({ kind: 'organization', appOrganizationId }));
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
