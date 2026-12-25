import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorityHolds,
  browserSessions,
  refreshGrants,
  subjectOperations,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
  thirdPartyRotatedTokens,
} from '../db/schema';
import { feedEntriesOfTransaction, liveFeedEntries } from '../revocation/store';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import { tryLockSubjectShared } from '../subjects/authority-locks';
import {
  assertAuthorityVersionFence,
  authorityAnswerFenced,
  authorityForBoundRow,
  browserSessionSatisfiesOrgSsoById,
  browserSessionSatisfiesOrgSsoLocked,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoFromLockedBrowserSession,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';
import { base64url } from '../token/credentials';
import { claimDeniedAudit } from '../token/denied-audit';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { endGrant } from './end';
import { noPersonalGrantSso, personalGrantSsoAllows, type PersonalGrantSso } from './personal-sso';
import { readThirdPartyRefresh, selectTokenScopes } from './refresh-queries';
import {
  THIRD_PARTY_REFRESH_IDLE_INTERVAL,
  storedAuthorizationDetails,
} from './third-party-family';
import type {
  RevokeInput,
  RevokeResult,
  ThirdPartyRefreshInput,
  ThirdPartyRefreshResult,
} from './store';

function authorityHeldSql(accountId: string) {
  return sql<boolean>`exists (
    select 1 from ${authorityHolds}
    where ${authorityHolds.subject} = ${accountId} and ${authorityHolds.state} = 'prepared'
  )`;
}

function versionFencedSql(accountId: string, authority: OrgAuthorityAnswer | null) {
  const version =
    authority === null || authority.kind === 'unavailable' ? undefined : authority.authorityVersion;
  if (version === undefined) return sql<boolean>`false`;
  return sql<boolean>`exists (
    select 1 from ${subjectOperations}
    where ${subjectOperations.target} = ${accountId}
      and ${subjectOperations.sourceVersion} > ${String(version)}::bigint
  )`;
}

export type LockedSelectedOrgMcpGrant = {
  amr: readonly string[];
  browserSessionId: string;
  connection: string | null;
  organization: string | null;
  authorityHeld: boolean;
  versionFenced: boolean;
  browserSession: {
    browserSessionId: string;
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
  };
};

/**
 * Locks the live selected-organization MCP grant family exclusively (the client stays shared),
 * verifies the live browser-session SSO proof under a shared lock, and returns the family state
 * together with the verified browser session proof. The caller holds the shared subject lock
 * before this row lock. A caller that refuses the grant on a prepared authority hold or a newer
 * authority version can pass `skipBrowserProofWhenFenced` to refuse those transient fences without
 * touching the browser session row.
 */
export async function lockCurrentSelectedOrgMcpGrant(
  tx: UtsDb,
  authority: OrgAuthorityAnswer | null,
  accountId: string,
  grantId: string,
  clientId: string,
  orgId: string | null,
  options?: { skipBrowserProofWhenFenced?: boolean }
): Promise<LockedSelectedOrgMcpGrant | null> {
  if (orgId === null) return null;
  const family = alias(thirdPartyGrantFamilies, 'family');
  const client = alias(thirdPartyClients, 'client');
  const consent = thirdPartyConsents;
  const token = thirdPartyRefreshTokens;
  const scopes = [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE];
  const clientSource = tx
    .select({ clientId: client.clientId, status: client.status })
    .from(client)
    .where(eq(client.clientId, clientId))
    .for('share', { of: [client] })
    .as('locked_client');
  const [source] = await tx
    .select({
      browserId: family.selectedSsoBrowserSessionId,
      connection: family.selectedSsoConnection,
      organization: family.selectedSsoOrganization,
      activation: consent.selectedSsoActivation,
      authTime: sql<string>`date_trunc('milliseconds', ${family.authTime})::text`,
      amr: family.amr,
      authorityHeld: authorityHeldSql(accountId),
      versionFenced: versionFencedSql(accountId, authority),
    })
    .from(family)
    .innerJoin(clientSource, eq(clientSource.clientId, family.clientId))
    .innerJoin(consent, eq(consent.id, family.consentId))
    .leftJoin(token, eq(token.familyId, family.id))
    .innerJoin(accounts, and(eq(accounts.id, family.accountId), eq(accounts.status, 'active')))
    .where(
      and(
        eq(family.id, grantId),
        eq(family.accountId, accountId),
        eq(family.clientId, clientId),
        eq(family.orgId, orgId),
        eq(family.scopes, scopes),
        eq(family.status, 'active'),
        sql`now() < ${family.expiresAt}`,
        sql`(${token.familyId} is null or now() < ${token.idleExpiresAt})`,
        eq(clientSource.status, 'active'),
        eq(consent.status, 'active'),
        eq(consent.accountId, accountId),
        eq(consent.clientId, clientId),
        eq(consent.orgId, orgId),
        eq(consent.scopes, scopes)
      )
    )
    .for('update', { of: [family] });
  if (!source || source.browserId === null) return null;
  if (
    options?.skipBrowserProofWhenFenced === true &&
    (source.authorityHeld || source.versionFenced)
  ) {
    return {
      amr: source.amr,
      browserSessionId: source.browserId,
      connection: source.connection,
      organization: source.organization,
      authorityHeld: source.authorityHeld,
      versionFenced: source.versionFenced,
      browserSession: {
        browserSessionId: source.browserId,
        ssoConnectionId: null,
        ssoOrganizationId: null,
      },
    };
  }
  const browserProof = await selectedOrgSsoFromBrowser(
    tx,
    authority,
    source.browserId,
    accountId,
    source.authTime,
    orgId
  );
  if (
    browserProof === null ||
    browserProof.connection !== source.connection ||
    browserProof.organization !== source.organization ||
    browserProof.activation !== source.activation
  )
    return null;
  return {
    amr: source.amr,
    browserSessionId: source.browserId,
    connection: source.connection,
    organization: source.organization,
    authorityHeld: source.authorityHeld,
    versionFenced: source.versionFenced,
    browserSession: {
      browserSessionId: source.browserId,
      ssoConnectionId: browserProof.connection,
      ssoOrganizationId: browserProof.organization,
    },
  };
}

export async function selectedOrgMcpGrantIsCurrent(
  tx: UtsDb,
  authority: OrgAuthorityAnswer | null,
  accountId: string,
  grantId: string,
  clientId: string,
  orgId: string | null,
  options?: { lock?: 'share' | 'update'; versionFenceChecked?: boolean }
): Promise<boolean> {
  if (orgId === null) return false;
  if (!options?.versionFenceChecked && (await authorityAnswerFenced(tx, accountId, authority)))
    return false;
  if (options?.lock === 'update') {
    return (
      (await lockCurrentSelectedOrgMcpGrant(tx, authority, accountId, grantId, clientId, orgId)) !==
      null
    );
  }
  const family = alias(thirdPartyGrantFamilies, 'family');
  const client = alias(thirdPartyClients, 'client');
  const browser = alias(browserSessions, 'browser');
  const consent = thirdPartyConsents;
  const token = thirdPartyRefreshTokens;
  const scopes = [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE];
  const filters = and(
    eq(family.id, grantId),
    eq(family.accountId, accountId),
    eq(family.clientId, clientId),
    eq(family.orgId, orgId),
    eq(family.scopes, scopes),
    eq(family.status, 'active'),
    sql`now() < ${family.expiresAt}`,
    sql`(${token.familyId} is null or now() < ${token.idleExpiresAt})`,
    eq(client.status, 'active'),
    eq(consent.status, 'active'),
    eq(consent.accountId, accountId),
    eq(consent.clientId, clientId),
    eq(consent.orgId, orgId),
    eq(consent.scopes, scopes)
  );
  const proof = {
    browserId: family.selectedSsoBrowserSessionId,
    connection: family.selectedSsoConnection,
    organization: family.selectedSsoOrganization,
    activation: consent.selectedSsoActivation,
  };
  const [source] = await tx
    .select({
      ...proof,
      sessionConnection: browser.ssoConnectionId,
      sessionOrganization: browser.ssoOrganizationId,
      sessionActivation: browser.selectedSsoActivation,
      sessionAuthTimeMatches: sql<boolean>`date_trunc('milliseconds', ${browser.authTime}) = date_trunc('milliseconds', ${family.authTime})`,
      sessionAmr: browser.amr,
    })
    .from(family)
    .innerJoin(client, eq(client.clientId, family.clientId))
    .innerJoin(consent, eq(consent.id, family.consentId))
    .leftJoin(token, eq(token.familyId, family.id))
    .innerJoin(accounts, and(eq(accounts.id, family.accountId), eq(accounts.status, 'active')))
    .innerJoin(
      browser,
      and(
        eq(browser.id, family.selectedSsoBrowserSessionId),
        eq(browser.accountId, accountId),
        eq(browser.status, 'active'),
        sql`now() < least(${browser.expiresAt}, ${browser.idleExpiresAt})`
      )
    )
    .where(filters)
    .for('share', { of: [family, client, browser], noWait: true });
  if (!source || source.browserId === null) return false;
  const browserProof = selectedOrgSsoFromLockedBrowserSession(authority, source.browserId, orgId, {
    ssoConnectionId: source.sessionConnection,
    ssoOrganizationId: source.sessionOrganization,
    selectedSsoActivation: source.sessionActivation,
    authTimeMatches: source.sessionAuthTimeMatches,
    amr: source.sessionAmr,
  });
  return (
    browserProof !== null &&
    browserProof.connection === source.connection &&
    browserProof.organization === source.organization &&
    browserProof.activation === source.activation
  );
}

async function rotatedFamily(tx: UtsDb, tokenHash: Uint8Array, lock: boolean) {
  const family = alias(thirdPartyGrantFamilies, 'family');
  const query = tx
    .select({
      id: family.id,
      clientId: family.clientId,
      accountId: family.accountId,
      serviceAccountId: family.serviceAccountId,
      active: sql<boolean>`${family.status} = 'active' AND ${gt(family.expiresAt, sql`now()`)}`,
    })
    .from(thirdPartyRotatedTokens)
    .innerJoin(family, eq(family.id, thirdPartyRotatedTokens.familyId))
    .where(
      sql`${thirdPartyRotatedTokens.tokenKey} = encode(substring(${tokenHash}::bytea FROM 1 FOR 16), 'hex')::uuid`
    );
  const [row] = await (lock ? query.for('update', { of: family }) : query);
  return row;
}

/**
 * Whether a family still holds its selected organization's live authority. A device-approved
 * family carries no activation of its own, so it binds to the browser session that approved it:
 * rotating the organization's current activation then invalidates the family. Every other
 * org-bound family (an authorization-code grant) carries the proof it was issued under, which must
 * still name the organization's live authority; a missing membership or a changed connection
 * refuses it. A policy that requires SSO is decided by the live proof, never by a stored one.
 */
export async function familyOrgAuthorityIsCurrent(
  tx: UtsDb,
  family: {
    accountId: string;
    orgId: string | null;
    amr: readonly string[];
    browserSessionId: string | null;
    connection: string | null;
    organization: string | null;
  },
  authority: OrgAuthorityAnswer | null,
  options?: {
    versionFenceChecked?: boolean;
    lockedBrowserSession?: {
      browserSessionId?: string;
      ssoConnectionId: string | null;
      ssoOrganizationId: string | null;
    };
  }
): Promise<boolean> {
  if (family.orgId === null) return true;
  if (
    !options?.versionFenceChecked &&
    (await authorityAnswerFenced(tx, family.accountId, authority))
  )
    return false;
  if (family.amr.includes('device_grant')) {
    const requirement = selectedOrgSsoRequirement(authority);
    if (requirement === 'not_member') return false;
    if (requirement !== 'required') return true;
    if (family.browserSessionId === null) return false;
    if (options?.lockedBrowserSession !== undefined) {
      const locked = options.lockedBrowserSession;
      if (
        locked.browserSessionId !== undefined &&
        locked.browserSessionId !== family.browserSessionId
      )
        return false;
      return browserSessionSatisfiesOrgSsoLocked(authority, locked);
    }
    return await browserSessionSatisfiesOrgSsoById(
      tx,
      authority,
      family.browserSessionId,
      family.accountId
    );
  }
  return selectedOrgAuthorityIsCurrent(authority, {
    connection: family.connection,
    organization: family.organization,
  });
}

export async function refreshThirdParty(
  tx: UtsDb,
  input: ThirdPartyRefreshInput,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<ThirdPartyRefreshResult> {
  const grant = await readThirdPartyRefresh(tx, input.tokenHash, true);
  if (grant && grant.orgId !== null) {
    // The version fence reads under the shared subject lock, as every refresh store does: a
    // membership removal holds that lock exclusively, so it either committed before the fence
    // read or waits for this transaction. The try form never queues behind the removal while
    // holding the family row lock the removal needs; it refuses retryable instead.
    if (!(await tryLockSubjectShared(tx, grant.accountId))) orgAuthorityUnavailable();
    await assertAuthorityVersionFence(
      tx,
      grant.accountId,
      authority === null || authority.kind === 'unavailable'
        ? undefined
        : authority.authorityVersion
    );
  }
  const refreshRef = base64url(input.tokenHash.subarray(0, 6));
  if (!grant) {
    const rotated = await rotatedFamily(tx, input.tokenHash, true);
    if (!rotated?.active || rotated.clientId !== input.clientId)
      return { outcome: 'invalid_grant', feedEntries: [] };
    await endGrant(tx, 'third_party', rotated.id, 'reuse_detected');
    await writeAuditEvent(tx, {
      environment: input.environment,
      type: 'ai.kilo.uts.refresh_token.reuse_detected',
      classUid: 6003,
      activityId: 99,
      outcome: 'denied',
      outcomeDetail: 'family revoked',
      accountId: rotated.accountId,
      attributes: {
        clientId: await auditClientId(rotated.clientId),
        grantId: rotated.id,
        refreshRef,
      },
    });
    return { outcome: 'reuse_detected', feedEntries: await feedEntriesOfTransaction(tx) };
  }
  // The organization-pending MCP grant keeps its own checks before the generic liveness answer:
  // a grant the caller did not enable, or whose selected organization changed, keeps its exact
  // refusal even when the family has also ended.
  if (
    grant.clientId === input.clientId &&
    grant.scopes.length === 1 &&
    grant.scopes[0] === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE
  ) {
    if (input.selectedMcpEnabled !== true) return { outcome: 'invalid_scope', feedEntries: [] };
    authorityForBoundRow(grant.orgId, authority);
    if (
      !(await selectedOrgMcpGrantIsCurrent(
        tx,
        authority,
        grant.accountId,
        grant.id,
        input.clientId,
        grant.orgId,
        { versionFenceChecked: true }
      ))
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
  }
  if (!grant.live || grant.clientId !== input.clientId)
    return { outcome: 'invalid_grant', feedEntries: [] };
  authorityForBoundRow(grant.orgId, authority);
  if (!(await familyOrgAuthorityIsCurrent(tx, grant, authority, { versionFenceChecked: true })))
    return { outcome: 'invalid_grant', feedEntries: [] };
  // A personal family has no organization authority to re-check, so its stored SSO proof and
  // its primary-email domain are checked here instead (src/grants/personal-sso.ts).
  if (
    grant.orgId === null &&
    !personalGrantSsoAllows(
      personal,
      { connection: grant.connection, organization: grant.organization },
      { flow: 'third_party_refresh', clientKind: 'third_party', grantId: grant.id }
    )
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  const role = orgAuthorityRole(authority);
  if (grant.serviceAccountId !== null && role !== 'owner' && role !== 'admin') {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  const chosen = selectTokenScopes(grant.scopes, input, role);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };
  // Under the family lock: a token rotated moments ago waits, and keeps working once it may.
  if (grant.rotationRetryAfter !== null)
    return { outcome: 'slow_down', retryAfterSeconds: grant.rotationRetryAfter };

  await tx.insert(thirdPartyRotatedTokens).values({
    tokenKey: sql`encode(substring(${input.tokenHash}::bytea FROM 1 FOR 16), 'hex')::uuid`,
    familyId: grant.id,
    familyExpiresAt: grant.expiresAt,
  });
  const [rotated] = await tx
    .update(thirdPartyRefreshTokens)
    .set({
      tokenHash: sql`${input.newTokenHash}`,
      issuedAt: sql`now()`,
      idleExpiresAt: sql`least(now() + ${THIRD_PARTY_REFRESH_IDLE_INTERVAL}, ${grant.expiresAt}::timestamptz)`,
    })
    .where(eq(thirdPartyRefreshTokens.familyId, grant.id))
    .returning({ expiresAt: thirdPartyRefreshTokens.idleExpiresAt });

  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.token.issued',
    classUid: 6003,
    activityId: 1,
    outcome: 'success',
    accountId: grant.accountId,
    attributes: {
      grantType: 'refresh_token',
      clientId: await auditClientId(grant.clientId),
      clientKind: 'third_party',
      grantId: grant.id,
      rotation: 'rotated',
      previousRefreshRef: refreshRef,
      refreshRef: base64url(input.newTokenHash.subarray(0, 6)),
      tokenRefs: tokenIds,
      scopes: chosen.scopes,
      audiences: chosen.audiences,
      tokenLifetimeSeconds: chosen.scopes.map(scope => String(accessTokenLifetimeSeconds(scope))),
      org: grant.orgId,
    },
  });
  return {
    outcome: 'issued',
    subjectId: grant.serviceAccountId ?? grant.accountId,
    familyId: grant.id,
    orgId: grant.orgId,
    ssoOrganizationId: grant.ssoOrganizationId,
    orgRole: role,
    authTime: new Date(grant.authTime),
    amr: grant.amr,
    scopes: chosen.scopes,
    tokenIds,
    refreshExpiresAt: new Date(rotated.expiresAt),
    ...storedAuthorizationDetails(grant.authorizationDetails),
  };
}

export async function revokeRefresh(tx: UtsDb, input: RevokeInput): Promise<RevokeResult> {
  const [first] = await tx
    .select({
      id: refreshGrants.id,
      clientId: refreshGrants.clientId,
      accountId: refreshGrants.accountId,
    })
    .from(refreshGrants)
    .where(sql`${refreshGrants.tokenHash} = ${input.tokenHash}`);
  const kind = first ? 'first_party' : 'third_party';
  let grant = first;
  if (!grant) {
    [grant] = await tx
      .select({
        id: thirdPartyGrantFamilies.id,
        clientId: thirdPartyGrantFamilies.clientId,
        accountId: thirdPartyGrantFamilies.accountId,
      })
      .from(thirdPartyRefreshTokens)
      .innerJoin(
        thirdPartyGrantFamilies,
        eq(thirdPartyGrantFamilies.id, thirdPartyRefreshTokens.familyId)
      )
      .where(sql`${thirdPartyRefreshTokens.tokenHash} = ${input.tokenHash}`);
    grant ??= await rotatedFamily(tx, input.tokenHash, false);
  }
  if (!grant) return { outcome: 'unknown', feedEntries: [] };
  const mismatch = grant.clientId !== input.clientId;
  if (!mismatch && (await endGrant(tx, kind, grant.id, 'sign_out')) === null) {
    if (kind === 'third_party') {
      return {
        outcome: 'already_revoked',
        feedEntries: await liveFeedEntries(tx, 'third_party_family', grant.id),
      };
    }
    const feedEntries = await liveFeedEntries(tx, 'grant', grant.id);
    const children = await tx
      .select({ id: refreshGrants.id })
      .from(refreshGrants)
      .where(eq(refreshGrants.parentGrantId, grant.id));
    if (children.length > 0)
      feedEntries.push(
        ...(await liveFeedEntries(
          tx,
          'grant',
          children.map(child => child.id)
        ))
      );
    return { outcome: 'already_revoked', feedEntries };
  }
  if (!mismatch || (await claimDeniedAudit(tx, kind, grant.id))) {
    const requestingClientRef = mismatch
      ? `sha256:${base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input.clientId))))}`
      : undefined;
    await writeAuditEvent(tx, {
      environment: input.environment,
      type: 'ai.kilo.uts.grant.revoked',
      classUid: 3002,
      activityId: 2,
      outcome: mismatch ? 'denied' : 'success',
      outcomeDetail: mismatch ? 'client mismatch' : undefined,
      accountId: grant.accountId,
      attributes: {
        clientId: await auditClientId(grant.clientId),
        requestingClientRef,
        clientKind: kind,
        grantId: grant.id,
        refreshRef: base64url(input.tokenHash.subarray(0, 6)),
        reason: 'sign_out',
      },
    });
  }
  return mismatch
    ? { outcome: 'client_mismatch', feedEntries: [] }
    : { outcome: 'revoked', feedEntries: await feedEntriesOfTransaction(tx) };
}
