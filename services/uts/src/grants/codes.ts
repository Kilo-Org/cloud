import {
  KILO_API_AUDIENCE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE as MOBILE_SCOPE,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MCP_AUDIENCE as MCP_AUDIENCE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE as MCP_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_NATIVE_CODE_LIFETIME_SECONDS,
  isOidcScope,
  oidcClaimsOf,
  orgPendingInteractionsScopeIssue,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { subjectNotRevoked } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import { primaryEmailVerified } from '../db/email-verification';
import {
  accounts,
  authorizationCodes,
  browserSessions,
  deviceSessions,
  refreshGrants,
  thirdPartyClients,
  thirdPartyConsents,
} from '../db/schema';
import { recordDeviceSignIn } from '../notices/sign-in';
import { FIRST_PARTY_CLIENTS, isRegisteredRedirect } from '../oauth/clients';
import { feedEntriesOfTransaction } from '../revocation/store';
import { isExtensionOrgAgentScopeSet } from '../scopes/policy';
import type { OrgBinding } from '../sso-authority/prefetch';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { lockSubjectShared } from '../subjects/authority-locks';
import { browserSessionLivenessSql } from '../subjects/predicates';
import {
  serviceAccountDelegationAdmitted,
  type ServiceAccountMembership,
} from '../subjects/service-account';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSsoLocked,
  cliOrgProofMatches,
  effectiveSessionSso,
  isCliOrgPermissionPolicy,
  orgAuthorityIsCurrent,
  orgProofMatches,
  selectedCliOrgAuthority,
  selectedOrgAuthorityIsCurrent,
  originalConnectionLive,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoFromLockedBrowserSession,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';
import { servesIdTokenAlg, signedResponseAlgOfDocument } from '../third-party/metadata';
import { allowsRefreshGrant } from '../third-party/store';
import { base64url } from '../token/credentials';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { endGrant } from './end';
import { codeIssuanceAllowed, grantIssuanceAllowed } from './limits';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  personalSsoFromBrowser,
  type PersonalGrantSso,
} from './personal-sso';
import { FIRST_PARTY_REFRESH_LIFETIMES } from './refresh-lifetimes';
import {
  consumeProof,
  grantAuthority,
  roleAllowsScopes,
  selectTokenScopes,
} from './refresh-queries';
import type { ExchangeCodeInput, ExchangeResult, IssueCodeInput, IssueCodeResult } from './store';
import {
  createThirdPartyFamily,
  createThirdPartyRefresh,
  storedAuthorizationDetails,
} from './third-party-family';

/**
 * Whether the subject still stands unrevoked as of `issued`: `subjectNotRevoked` is a WHERE-clause
 * predicate, so it runs here against the subject's own account row, the same way the session and
 * ticket statements read it. A reset stamps `revoked_before`, which refuses a credential approved
 * before it; a sign-in after the reset is newer than the stamp and passes.
 */
export async function subjectIsUnrevoked(
  tx: UtsDb,
  accountId: string,
  issued: SQL
): Promise<boolean> {
  const [row] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), subjectNotRevoked(tx, accounts.id, issued)));
  return row !== undefined;
}

export async function issueCode(
  tx: UtsDb,
  input: IssueCodeInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso: OrgAuthority | null,
  serviceAccount: ServiceAccountMembership | null = null
): Promise<IssueCodeResult> {
  const { accountId, orgId, client, scopes, audiences, browserSessionId, redirectUri } = input;
  await lockSubjectShared(tx, accountId);
  if (!(await subjectIsUnrevoked(tx, accountId, sql`${input.authTime.toISOString()}::timestamptz`)))
    return { outcome: 'access_denied' };
  // A browser approval is only as live as the session that rendered it, so an ended or expired
  // session cannot mint a code even where the request needs no organization proof.
  let browserSession:
    | {
        id: string;
        authTimeMatches: boolean;
        provenAuthTime: string | null;
        amr: readonly string[];
        ssoConnectionId: string | null;
        ssoOrganizationId: string | null;
        selectedSsoActivation: string | null;
      }
    | undefined;
  let sessionAuthTimeMatches = false;
  if (browserSessionId !== null) {
    const [session] = await tx
      .select({
        id: browserSessions.id,
        authTimeMatches: sql<boolean>`date_trunc('milliseconds', ${browserSessions.authTime}) = ${input.authTime.toISOString()}::timestamptz`,
        provenAuthTime: browserSessions.provenAuthTime,
        amr: browserSessions.amr,
        ssoConnectionId: browserSessions.ssoConnectionId,
        ssoOrganizationId: browserSessions.ssoOrganizationId,
        selectedSsoActivation: browserSessions.selectedSsoActivation,
      })
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.id, browserSessionId),
          eq(browserSessions.accountId, accountId),
          eq(browserSessions.status, 'active'),
          sql`now() < least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`
        )
      )
      .for('share');
    if (!session) return { outcome: 'access_denied' };
    browserSession = session;
    sessionAuthTimeMatches = session.authTimeMatches;
  }
  const mcp = scopes.includes(MCP_SCOPE);
  const mobile = orgId !== null && scopes.includes(MOBILE_SCOPE);
  const extension = client.clientId === KILO_EXTENSION_CLIENT_ID && orgId !== null;
  const extensionClient = FIRST_PARTY_CLIENTS.get(KILO_EXTENSION_CLIENT_ID);
  const cliOrg =
    orgId !== null && isCliOrgPermissionPolicy(client.clientId, orgId, scopes)
      ? selectedCliOrgAuthority(authority)
      : null;
  if (
    cliOrg !== null &&
    (client.kind !== 'first_party' ||
      browserSessionId === null ||
      cliOrg.kind === 'not_member' ||
      cliOrg.kind === 'invalid_sso')
  ) {
    return { outcome: 'access_denied' };
  }
  if (cliOrg?.kind === 'open' && !sessionAuthTimeMatches) return { outcome: 'access_denied' };
  const firstParty = client.kind !== 'third_party';
  const clientKind = firstParty ? 'first_party' : 'third_party';
  const consentId = client.kind === 'third_party' ? client.consentId : null;
  const pendingIssue = orgPendingInteractionsScopeIssue({
    scopes,
    client: { kind: client.kind, clientId: client.clientId },
    orgId,
    audiences,
    redirectUri,
    mobileAudience: KILO_API_AUDIENCE,
    mcpAudience: MCP_AUDIENCE,
  });
  if (pendingIssue !== null) return { outcome: 'invalid_scope' };
  if (!(await codeIssuanceAllowed(tx, accountId, client.clientId))) {
    return { outcome: 'rate_limited' };
  }
  const delegatedServiceAccountId =
    client.kind === 'third_party' ? (input.serviceAccountId ?? null) : null;
  const authorizationDetails =
    client.kind === 'third_party' ? (input.authorizationDetails ?? null) : null;
  const oidc = scopes.some(isOidcScope);
  // An ID Token names the signed-in person; a Service Account delegation has none to name.
  if (oidc && delegatedServiceAccountId !== null) return { outcome: 'invalid_scope' };
  let consentActivation: string | null = null;
  if (mcp) {
    const { rows } =
      await tx.execute(sql`SELECT selected_sso_activation::text AS activation FROM ${thirdPartyConsents}
      WHERE id = ${consentId} AND account_id = ${accountId} AND client_id = ${client.clientId}
      AND org_id = ${orgId} AND status = 'active' AND scopes = ${sql.param(scopes)}::text[]
      AND service_account_id IS NOT DISTINCT FROM ${delegatedServiceAccountId} FOR SHARE`);
    if (rows.length === 0) return { outcome: 'consent_required' };
    const row = rows[0];
    if (typeof row.activation === 'string') consentActivation = row.activation;
  }
  if (
    extension &&
    (!firstParty ||
      !isExtensionOrgAgentScopeSet(scopes) ||
      audiences.length !== 1 ||
      audiences[0] !== KILO_API_AUDIENCE ||
      extensionClient === undefined ||
      !isRegisteredRedirect(extensionClient, redirectUri, {
        environment: input.environment,
        extensionRedirectUris: input.extensionRedirectUris,
      }))
  )
    return { outcome: 'invalid_scope' };
  const orgRequired = selectedOrgSsoRequirement(authority) === 'required';
  const requiresProof = mcp || mobile || orgRequired || cliOrg?.kind === 'required';
  if (
    orgRequired &&
    (browserSession === undefined ||
      !browserSessionSatisfiesOrgSsoLocked(authority, browserSession))
  )
    return { outcome: 'access_denied' };
  const proof =
    requiresProof && browserSession !== undefined && orgId !== null
      ? selectedOrgSsoFromLockedBrowserSession(authority, browserSession.id, orgId, browserSession)
      : !requiresProof && browserSession !== undefined && sessionAuthTimeMatches
        ? personalSsoFromBrowser(browserSession, sessionSso)
        : null;
  // An SSO browser session carrying a stored connection must also carry its live approving
  // proof: when the connection authority resolves to a non-live or non-matching answer (or the
  // session has no organization to name), personalSsoFromBrowser drops the proof, so refuse here
  // instead of issuing an SSO-asserted code without the connection it approved.
  if (
    !requiresProof &&
    browserSession !== undefined &&
    browserSession.amr.includes('sso') &&
    browserSession.ssoConnectionId !== null &&
    proof === null
  )
    return { outcome: 'access_denied' };
  if (requiresProof && (orgId === null || proof === null)) return { outcome: 'access_denied' };
  if (cliOrg?.kind === 'required' && !cliOrgProofMatches(cliOrg, proof))
    return { outcome: 'access_denied' };
  if (mcp && proof?.activation !== consentActivation) return { outcome: 'consent_required' };

  const { active, role } = await grantAuthority(tx, accountId, authority);
  if (!active) return { outcome: 'access_denied' };
  if (
    !(await serviceAccountDelegationAdmitted(tx, delegatedServiceAccountId, role, serviceAccount))
  ) {
    return { outcome: 'access_denied' };
  }
  if (!roleAllowsScopes(scopes, role)) return { outcome: 'invalid_scope' };
  // The MCP consent statement above already matched this consent with the exact scope set under
  // `FOR SHARE`, which implies the broader containment read below; only other third-party scope
  // sets reach it.
  if (consentId !== null && !mcp) {
    const [consent] = await tx
      .select({ id: thirdPartyConsents.id })
      .from(thirdPartyConsents)
      .where(
        and(
          eq(thirdPartyConsents.id, consentId),
          eq(thirdPartyConsents.accountId, accountId),
          eq(thirdPartyConsents.clientId, client.clientId),
          eq(thirdPartyConsents.status, 'active'),
          sql`${thirdPartyConsents.orgId} IS NOT DISTINCT FROM ${orgId}::uuid`,
          sql`${thirdPartyConsents.scopes} @> ${sql.param(scopes)}::text[]`,
          sql`${thirdPartyConsents.serviceAccountId} IS NOT DISTINCT FROM ${delegatedServiceAccountId}`
        )
      );
    if (!consent) return { outcome: 'consent_required' };
  }
  if (
    client.kind !== 'confidential_web' &&
    !(await grantIssuanceAllowed(tx, accountId, client.clientId))
  ) {
    return { outcome: 'grant_limit' };
  }
  const mobileBrowserVerified = input.mobileBrowserVerified === true;
  if (
    mobileBrowserVerified &&
    (client.kind !== 'first_party' ||
      client.clientId !== KILO_MOBILE_CLIENT_ID ||
      browserSessionId === null)
  ) {
    return { outcome: 'access_denied' };
  }
  const provenAuthTime =
    browserSessionId === null
      ? (input.provenAuthTime?.toISOString() ?? null)
      : (browserSession?.provenAuthTime ?? null);
  await tx.execute(sql`INSERT INTO ${authorizationCodes} (
    code_hash, client_id, client_kind, account_id, browser_session_id, redirect_uri, resources, scopes,
    org_id, code_challenge, dpop_jkt, auth_time, amr, expires_at, consent_id,
    selected_sso_connection, selected_sso_organization, selected_sso_activation, service_account_id,
    nonce, authorization_details, proven_auth_time, mobile_browser_verified
  ) VALUES (${input.codeHash}, ${client.clientId}, ${clientKind}, ${accountId}, ${browserSessionId},
    ${redirectUri}, ${sql.param(audiences)}::uts.audience[], ${sql.param(scopes)}::text[], ${orgId},
    ${input.codeChallenge}, ${client.kind === 'first_party' ? client.dpopJkt : null}, ${input.authTime},
    ${sql.param(input.amr)}::uts.auth_method[], now() + interval '${sql.raw(
      String(UTS_NATIVE_CODE_LIFETIME_SECONDS)
    )} seconds', ${consentId},
    ${proof?.connection ?? null}, ${proof?.organization ?? null}, ${proof?.activation ?? null},
    ${delegatedServiceAccountId}, ${oidc ? (input.nonce ?? null) : null},
    ${authorizationDetails === null ? null : JSON.stringify(authorizationDetails)}::jsonb,
    ${provenAuthTime}, ${mobileBrowserVerified})`);
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.authorization_code.issued',
    classUid: 6003,
    activityId: 1,
    outcome: 'success',
    accountId,
    attributes: {
      clientId: await auditClientId(client.clientId),
      clientKind,
      codeRef: base64url(input.codeHash.subarray(0, 6)),
      scopes,
      audiences: scopes.map(scope => scope.split(':', 1)[0]),
      org: orgId,
      ...(mobileBrowserVerified ? { mobileBrowserVerified: true } : {}),
    },
  });
  return { outcome: 'issued', orgRole: role };
}

export type BrowserSessionOrigin = {
  ssoOrganizationId: string | null;
  providerIssuer: string | null;
  providerClientId: string | null;
  providerSid: string | null;
};

export const EMPTY_BROWSER_ORIGIN: BrowserSessionOrigin = {
  ssoOrganizationId: null,
  providerIssuer: null,
  providerClientId: null,
  providerSid: null,
};

/**
 * The share-locked issuing browser session's WorkOS organization and upstream OIDC session
 * binding. A code or device approval is only as live as the session that rendered it, so an
 * ended, expired, or subject-revoked session has no origin (`null`); a null session id has none.
 */
export async function lockedLiveBrowserSessionOrigin(
  tx: UtsDb,
  browserSessionId: string | null
): Promise<BrowserSessionOrigin | null> {
  if (browserSessionId === null) return EMPTY_BROWSER_ORIGIN;
  const [liveSession] = await tx
    .select({
      ssoOrganizationId: browserSessions.ssoOrganizationId,
      providerIssuer: browserSessions.providerIssuer,
      providerClientId: browserSessions.providerClientId,
      providerSid: browserSessions.providerSid,
    })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, browserSessionId),
        browserSessionLivenessSql({
          status: browserSessions.status,
          idleExpiresAt: browserSessions.idleExpiresAt,
          expiresAt: browserSessions.expiresAt,
          accountId: browserSessions.accountId,
          issuedAt: browserSessions.createdAt,
        })
      )
    )
    .for('share');
  return liveSession ?? null;
}

async function consumeFreshCode(tx: UtsDb, key: SQL, grantId: string): Promise<boolean> {
  const updated = await tx
    .update(authorizationCodes)
    .set({ status: 'consumed', consumedAt: sql`now()`, grantId })
    .where(and(key, gt(authorizationCodes.expiresAt, sql`clock_timestamp()`)));
  return updated.rowCount === 1;
}

export async function exchangeCode(
  tx: UtsDb,
  input: ExchangeCodeInput,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso = noPersonalGrantSso,
  prefetched?: Pick<OrgBinding, 'accountId' | 'orgId'> | null,
  sessionSso?: OrgAuthority | null,
  serviceAccount: ServiceAccountMembership | null = null
): Promise<ExchangeResult> {
  const { binding, codeHash, clientId, grantId, refreshTokenHash } = input;
  const key = sql`${authorizationCodes.codeHash} = ${codeHash}`;
  let accountId: string;
  let orgId: string | null;
  if (prefetched !== undefined && prefetched !== null) {
    accountId = prefetched.accountId;
    orgId = prefetched.orgId;
  } else {
    const [identified] = await tx
      .select({
        accountId: authorizationCodes.accountId,
        orgId: authorizationCodes.orgId,
      })
      .from(authorizationCodes)
      .where(key);
    if (!identified) return { outcome: 'invalid_grant', feedEntries: [] };
    accountId = identified.accountId;
    orgId = identified.orgId;
  }
  // The reset holds the exclusive subject lock and sweeps issued codes; this statement takes the
  // shared half first, so a code whose approval predates the reset cannot redeem after it and
  // cannot be swept while it redeems.
  await lockSubjectShared(tx, accountId);
  const [row] = await tx
    .select({
      code: authorizationCodes,
      fresh: sql<boolean>`${gt(authorizationCodes.expiresAt, sql`now()`)}`,
    })
    .from(authorizationCodes)
    .where(
      and(key, subjectNotRevoked(tx, authorizationCodes.accountId, authorizationCodes.authTime))
    )
    .for('update', binding.kind === 'first_party' && orgId !== null ? { noWait: true } : undefined);
  if (!row) return { outcome: 'invalid_grant', feedEntries: [] };
  const { code, fresh } = row;
  const codeOrg = {
    connection: code.selectedSsoConnection,
    organization: code.selectedSsoOrganization,
  };
  // Reuse detection runs before the authority checks: a consumed code replayed after the org's
  // authority changed must still end its grant and record the reuse, not answer a quiet refusal.
  const retry = code.status === 'consumed';
  // OAuth 2.1 section 4.1.1 with mandatory PKCE S256: a CIMD third-party client with exactly one
  // registered redirect URI may omit `redirect_uri` when that sole URI matches the code.
  let redirectMatches: boolean;
  if (input.redirectUri !== null) {
    redirectMatches = code.redirectUri === input.redirectUri;
  } else if (binding.kind === 'third_party' && code.clientId === clientId) {
    const [registeredClient] = await tx
      .select({ redirectUris: thirdPartyClients.redirectUris })
      .from(thirdPartyClients)
      .where(eq(thirdPartyClients.clientId, code.clientId));
    redirectMatches =
      registeredClient !== undefined &&
      registeredClient.redirectUris.length === 1 &&
      registeredClient.redirectUris[0] === code.redirectUri;
  } else {
    redirectMatches = false;
  }
  // The binding alone, without the code's remaining lifetime: it is what proves the caller
  // holds the verifier (and, for a first-party code, the DPoP key) the code was issued to.
  const bindingMatches =
    code.clientId === clientId &&
    redirectMatches &&
    code.codeChallenge === input.codeChallenge &&
    code.clientKind === binding.kind &&
    (binding.kind === 'first_party'
      ? code.dpopJkt?.equals(binding.proof.jkt) === true
      : code.dpopJkt === null);
  const same = fresh && bindingMatches;
  const codeRef = base64url(codeHash.subarray(0, 6));
  // RFC 6749 section 4.1.2 / OAuth 2.1 section 4.1.3: every authorization code is strictly
  // single-use. A replay whose binding does not match proves nothing about the legitimate
  // exchange (so a bare code leaked in history/logs cannot DoS the victim's grant); any replay
  // that matches the full binding revokes the issued grant immediately.
  if (retry && !bindingMatches) return { outcome: 'invalid_grant', feedEntries: [] };
  if (retry) {
    // Reject a replayed HTTP DPoP proof before revoking the grant: an intercepted exact replay
    // of the original token request proves no private-key misuse and must not DoS the session.
    if (binding.kind === 'first_party' && !(await consumeProof(tx, binding.proof))) {
      return { outcome: 'dpop_replay', feedEntries: [] };
    }
    if (
      code.grantId !== null &&
      (await endGrant(tx, code.clientKind, code.grantId, 'reuse_detected')) !== null
    ) {
      await writeAuditEvent(tx, {
        environment: input.environment,
        type: 'ai.kilo.uts.authorization_code.reused',
        classUid: 6003,
        activityId: 99,
        outcome: 'denied',
        outcomeDetail: 'grant revoked',
        accountId: code.accountId,
        attributes: {
          clientId: await auditClientId(code.clientId),
          codeRef,
          grantId: code.grantId,
        },
      });
      return {
        outcome: 'invalid_grant',
        feedEntries: await feedEntriesOfTransaction(tx),
        deniedAudited: true,
      };
    }
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  let sessionLockedBySsoCheck = false;
  if (
    binding.kind === 'third_party' &&
    code.clientId === clientId &&
    code.scopes.length === 1 &&
    code.scopes[0] === MCP_SCOPE
  ) {
    const proof =
      code.browserSessionId !== null && code.orgId !== null
        ? await selectedOrgSsoFromBrowser(
            tx,
            authority,
            code.browserSessionId,
            code.accountId,
            new Date(code.authTime).toISOString(),
            code.orgId
          )
        : null;
    const codeProof = { ...codeOrg, activation: code.selectedSsoActivation };
    if (!orgProofMatches(proof, codeProof)) return { outcome: 'invalid_grant', feedEntries: [] };
    sessionLockedBySsoCheck = true;
  } else if (binding.kind === 'first_party' && code.clientId === clientId && code.orgId !== null) {
    // A CLI permission-policy code keeps the strict predicate it was issued under: one live
    // connection with a verified domain, not merely a proof that names a live one.
    const current = orgAuthorityIsCurrent(
      code.clientId,
      code.orgId,
      code.scopes,
      authority,
      codeOrg
    );
    if (!current) return { outcome: 'invalid_grant', feedEntries: [] };
  }
  if (!same) return { outcome: 'invalid_grant', feedEntries: [] };
  // A code issued just before its browser session ended (sign-out, Apple consent revocation)
  // must not redeem into a new long-lived grant: the issuing session must still be live. The
  // same share-locked row supplies the SSO organization and upstream OIDC session binding the
  // grant inherits; an MCP code already locked that live row through its SSO proof.
  let browserOrigin = EMPTY_BROWSER_ORIGIN;
  if (code.browserSessionId !== null && !sessionLockedBySsoCheck) {
    const origin = await lockedLiveBrowserSessionOrigin(tx, code.browserSessionId);
    if (origin === null) return { outcome: 'invalid_grant', feedEntries: [] };
    browserOrigin = origin;
  }
  // A personal code re-checks its stored proof against the original connection and the
  // account's primary-email domain before copying that proof into the grant.
  if (
    code.orgId === null &&
    !personalGrantSsoAllows(personal, codeOrg, {
      flow: 'authorization_code',
      clientKind: binding.kind,
      grantId: input.grantId,
    })
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  authorityForBoundRow(code.orgId, authority);
  if (
    binding.kind === 'third_party' &&
    code.orgId !== null &&
    !selectedOrgAuthorityIsCurrent(authority, codeOrg)
  ) {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  // An organization-bound code keeps the approving session's WorkOS connection check even where
  // the organization's SSO policy is optional. An unavailable session authority stays retryable
  // inside `originalConnectionLive`; any other non-live session answer falls back to an
  // organization-resolved authority that proves a live connection, matching device sessions.
  if (
    code.orgId !== null &&
    !originalConnectionLive(effectiveSessionSso(sessionSso, authority), codeOrg)
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  if (binding.kind === 'first_party' && !(await consumeProof(tx, binding.proof))) {
    return { outcome: 'dpop_replay', feedEntries: [] };
  }
  const chosen = selectTokenScopes(code.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };
  const { active, role } = await grantAuthority(tx, code.accountId, authority);
  if (!active) return { outcome: 'invalid_grant', feedEntries: [] };
  if (!(await serviceAccountDelegationAdmitted(tx, code.serviceAccountId, role, serviceAccount))) {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }

  if (!roleAllowsScopes(chosen.scopes, role)) return { outcome: 'invalid_scope', feedEntries: [] };

  // OIDC Core 3.1.3.3: the ID Token's inputs are read before the code is consumed, so a refusal
  // here leaves nothing written.
  const oidcScope = chosen.scopes.find(isOidcScope);
  let oidc: Extract<ExchangeResult, { outcome: 'issued' }>['oidc'];
  if (oidcScope !== undefined) {
    if (code.serviceAccountId !== null) return { outcome: 'invalid_scope', feedEntries: [] };
    let email: { address: string; verified: boolean } | null = null;
    if (oidcClaimsOf(oidcScope).email) {
      const [account] = await tx
        .select({
          address: accounts.primaryEmail,
          verified: primaryEmailVerified(),
        })
        .from(accounts)
        .where(eq(accounts.id, code.accountId));
      if (!account) return { outcome: 'invalid_grant', feedEntries: [] };
      email = { address: account.address, verified: account.verified };
    }
    const { provenAuthTime } = code;
    oidc = {
      nonce: code.nonce ?? null,
      email,
      ...(provenAuthTime === null ? {} : { provenAuthTime: new Date(provenAuthTime) }),
    };
  }
  const details = storedAuthorizationDetails(code.authorizationDetails);

  let deadline: string | null;
  /** The SSO organization the interactive sign-in proved; null for any other grant. */
  let ssoOrganizationId: string | null = null;
  if (binding.kind === 'first_party') {
    if (!(await grantIssuanceAllowed(tx, code.accountId, clientId))) {
      return { outcome: 'grant_limit', feedEntries: [] };
    }
    if (!(await consumeFreshCode(tx, key, grantId))) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
    const { clientClass, device } = binding;
    const { idleDays, absoluteDays: maxDays } = FIRST_PARTY_REFRESH_LIFETIMES[clientClass];
    const origin = code.browserSessionId === null ? EMPTY_BROWSER_ORIGIN : browserOrigin;
    ssoOrganizationId = origin.ssoOrganizationId;
    const { rows } = await tx.execute(sql`INSERT INTO ${deviceSessions} (
        account_id, client_class, device_label, platform, auth_time, amr, client_ip, asn, country, city,
        sso_organization_id, provider_issuer, provider_client_id, provider_sid, proven_auth_time
      ) VALUES (${code.accountId}, ${clientClass}, ${device.label}, ${device.platform}, ${code.authTime},
        ${sql.param(code.amr)}::uts.auth_method[], ${device.clientIp}, ${device.asn}, ${device.country}, ${device.city},
        ${ssoOrganizationId}, ${origin.providerIssuer}, ${origin.providerClientId}, ${origin.providerSid},
        ${code.provenAuthTime})
      RETURNING id`);
    const sessionId: unknown = rows[0]?.id;
    if (typeof sessionId !== 'string') throw new Error('device session insert returned no ID');
    const inserted = await tx.execute(sql`INSERT INTO ${refreshGrants} (
        id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt, allowed_scopes,
        org_id, idle_expires_at, expires_at, selected_sso_connection, selected_sso_organization, selected_sso_activation
      ) VALUES (${grantId}, ${code.accountId}, ${sessionId}, ${clientId}, ${clientClass}, ${refreshTokenHash},
        ${binding.proof.jkt}, ${sql.param(code.scopes)}::text[], ${code.orgId}, now() + make_interval(days => ${idleDays}),
        now() + make_interval(days => ${maxDays}), ${code.selectedSsoConnection ?? null},
        ${code.selectedSsoOrganization ?? null}, ${code.selectedSsoActivation ?? null}) RETURNING idle_expires_at::text AS deadline`);
    await recordDeviceSignIn(tx, {
      accountId: code.accountId,
      deviceSessionId: sessionId,
      parentGrantId: null,
      dpopJkt: Buffer.from(binding.proof.jkt),
      amr: code.amr,
      clientClass,
      deviceLabel: device.label,
      platform: device.platform,
      clientIp: device.clientIp,
      asn: device.asn,
      country: device.country,
      city: device.city,
    });
    const idleExpiry: unknown = inserted.rows[0]?.deadline;
    if (typeof idleExpiry !== 'string')
      throw new Error('refresh grant insert returned no deadline');
    deadline = idleExpiry;
  } else {
    if (code.consentId === null) return { outcome: 'invalid_grant', feedEntries: [] };
    // Withdrawal updates this row before enumerating families; hold the lock through the insert.
    const consent = alias(thirdPartyConsents, 'consent');
    // `FOR SHARE OF` takes unqualified names, so the client is an alias too; it keeps the table
    // name because `allowsRefreshGrant` refers to the client's columns by that name.
    const client = alias(thirdPartyClients, 'third_party_clients');
    const [activeConsent] = await tx
      .select({
        id: consent.id,
        refreshToken: allowsRefreshGrant,
        document: client.document,
        idTokenAlg: sql<unknown>`${client.document} -> 'id_token_signed_response_alg'`,
      })
      .from(consent)
      .innerJoin(client, eq(client.clientId, consent.clientId))
      .where(
        and(
          eq(consent.id, code.consentId),
          eq(consent.status, 'active'),
          eq(client.status, 'active'),
          sql`${consent.scopes} @> ${sql.param(code.scopes)}::text[]`
        )
      )
      // FOR SHARE on the client too: a concurrent block conflicts with it, and EvalPlanQual
      // re-reads the blocked status, so no family survives under a blocked client.
      .for('share', { of: [consent, client] });
    if (!activeConsent) return { outcome: 'invalid_grant', feedEntries: [] };
    // The document can change after `/authorize` admitted the scope. The family keeps every scope
    // of the code, so an exchange that narrows an OIDC scope away is refused too.
    if (code.scopes.some(isOidcScope) && !servesIdTokenAlg(activeConsent.idTokenAlg)) {
      return { outcome: 'invalid_scope', feedEntries: [] };
    }
    if (!(await grantIssuanceAllowed(tx, code.accountId, clientId))) {
      return { outcome: 'grant_limit', feedEntries: [] };
    }
    if (!(await consumeFreshCode(tx, key, grantId))) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
    const signedResponseAlg = signedResponseAlgOfDocument(activeConsent.document);
    if (oidc !== undefined && signedResponseAlg !== undefined) {
      oidc = { ...oidc, signedResponseAlg };
    }
    const hasSelectedSso =
      code.browserSessionId !== null &&
      code.selectedSsoConnection !== null &&
      code.selectedSsoOrganization !== null;
    // Emit the session's real SSO organization even without a selected-org proof, so a
    // cross-organization token carries true provenance instead of an `amr`-only admission.
    ssoOrganizationId = hasSelectedSso
      ? code.selectedSsoOrganization
      : code.browserSessionId === null
        ? null
        : browserOrigin.ssoOrganizationId;
    await createThirdPartyFamily(tx, {
      refreshable: activeConsent.refreshToken,
      id: grantId,
      accountId: code.accountId,
      clientId,
      consentId: activeConsent.id,
      scopes: code.scopes,
      orgId: code.orgId,
      serviceAccountId: code.serviceAccountId ?? null,
      authTime: code.authTime,
      amr: code.amr,
      selectedSsoBrowserSessionId: hasSelectedSso ? code.browserSessionId : null,
      selectedSsoConnection: hasSelectedSso ? code.selectedSsoConnection : null,
      selectedSsoOrganization: hasSelectedSso ? code.selectedSsoOrganization : null,
      ssoOrganizationId,
      issuerBrowserSessionId: code.browserSessionId,
      ...details,
    });
    deadline = activeConsent.refreshToken
      ? await createThirdPartyRefresh(tx, grantId, refreshTokenHash)
      : null;
  }

  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.grant.created',
    classUid: 3002,
    activityId: 1,
    outcome: 'success',
    accountId: code.accountId,
    attributes: {
      grantType: 'authorization_code',
      clientId: await auditClientId(code.clientId),
      clientKind: code.clientKind,
      grantId,
      codeRef,
      refreshRef: base64url(refreshTokenHash.subarray(0, 6)),
      tokenRefs: tokenIds,
      scopes: chosen.scopes,
      audiences: chosen.audiences,
      tokenLifetimeSeconds: chosen.scopes.map(scope => String(accessTokenLifetimeSeconds(scope))),
      org: code.orgId,
    },
  });
  return {
    outcome: 'issued',
    refreshExpiresAt: deadline === null ? null : new Date(deadline),
    subjectId:
      binding.kind === 'third_party' ? (code.serviceAccountId ?? code.accountId) : code.accountId,
    orgId: code.orgId,
    ssoOrganizationId,
    orgRole: role,
    authTime: new Date(code.authTime),
    amr: code.amr,
    tokenIds,
    scopes: chosen.scopes,
    ...(oidc === undefined ? {} : { oidc }),
    ...details,
  };
}
