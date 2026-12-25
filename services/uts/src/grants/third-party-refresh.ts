import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditClientId, auditEventJson, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  auditEvents,
  browserSessions,
  refreshGrants,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
  thirdPartyRotatedTokens,
} from '../db/schema';
import { feedEntriesOfTransaction, liveFeedEntries } from '../revocation/store';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  serviceAccountDelegationAdmitted,
  type ServiceAccountMembership,
} from '../subjects/service-account';
import {
  authorityAnswerFenced,
  authorityAnswerVersion,
  authorityForBoundRow,
  authorityVersionFenceSql,
  browserSessionSatisfiesOrgSsoById,
  browserSessionSatisfiesOrgSsoLocked,
  orgAuthorityRole,
  type OrgProof,
  preparedHoldSql,
  orgAuthorityUnavailable,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoFromLockedBrowserSession,
  selectedOrgSsoRequirement,
  subjectHoldState,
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

function selectedOrgMcpGrantQuery(
  tx: UtsDb,
  accountId: string,
  grantId: string,
  clientId: string,
  orgId: string,
  lock: 'share' | 'update'
) {
  const family = alias(thirdPartyGrantFamilies, 'family');
  const client = alias(thirdPartyClients, 'client');
  const browser = alias(browserSessions, 'browser');
  const consent = thirdPartyConsents;
  const token = thirdPartyRefreshTokens;
  const scopes = [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE];
  // The denied-audit claim updates the family row, so a caller that may refuse the grant must
  // hold the family exclusively before it reaches that claim. The shared client row is only
  // read, never updated, so it keeps its shared lock inside the join instead of being upgraded
  // globally for every MCP client.
  const clientSource =
    lock === 'update'
      ? tx
          .select({ clientId: client.clientId, status: client.status })
          .from(client)
          .where(eq(client.clientId, clientId))
          .for('share', { of: [client] })
          .as('locked_client')
      : client;
  const filters = and(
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
  );
  return { family, client, browser, consent, token, clientSource, filters };
}

export type LockedSelectedOrgMcpGrant = {
  scopes: readonly string[];
  amr: readonly string[];
  browserSessionId: string;
  connection: string | null;
  organization: string | null;
  authorityHeld: boolean;
  versionFenced: boolean;
  browserProof: OrgProof;
};

/**
 * Lock and verify the selected organization's MCP pending-interactions family, returning the
 * locked family state together with the verified browser proof so the caller can finish the
 * exchange without re-reading the family or browser session. The family row is locked
 * exclusively while the client row stays under a shared lock; the authority fence is computed
 * inline unless the caller proves it already checked it.
 */
export async function lockCurrentSelectedOrgMcpGrant(
  tx: UtsDb,
  authority: OrgAuthorityAnswer | null,
  accountId: string,
  grantId: string,
  clientId: string,
  orgId: string | null,
  options?: { authorityFenceChecked?: boolean }
): Promise<LockedSelectedOrgMcpGrant | null> {
  if (orgId === null) return null;
  const { family, consent, token, clientSource, filters } = selectedOrgMcpGrantQuery(
    tx,
    accountId,
    grantId,
    clientId,
    orgId,
    'update'
  );
  const authorityFenceChecked = options?.authorityFenceChecked === true;
  const [source] = await tx
    .select({
      browserId: family.selectedSsoBrowserSessionId,
      connection: family.selectedSsoConnection,
      organization: family.selectedSsoOrganization,
      activation: consent.selectedSsoActivation,
      authTime: sql<string>`date_trunc('milliseconds', ${family.authTime})::text`,
      scopes: family.scopes,
      amr: family.amr,
      authorityHeld: authorityFenceChecked ? sql<boolean>`false` : preparedHoldSql(accountId),
      versionFenced: authorityFenceChecked
        ? sql<boolean>`false`
        : authorityVersionFenceSql(accountId, authorityAnswerVersion(authority)),
    })
    .from(family)
    .innerJoin(clientSource, eq(clientSource.clientId, family.clientId))
    .innerJoin(consent, eq(consent.id, family.consentId))
    .leftJoin(token, eq(token.familyId, family.id))
    .innerJoin(accounts, and(eq(accounts.id, family.accountId), eq(accounts.status, 'active')))
    .where(filters)
    .for('update', { of: [family] });
  const browserId = source?.browserId ?? null;
  if (!source || browserId === null) return null;
  const browserProof = await selectedOrgSsoFromBrowser(
    tx,
    authority,
    browserId,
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
    scopes: source.scopes,
    amr: source.amr,
    browserSessionId: browserId,
    connection: source.connection,
    organization: source.organization,
    authorityHeld: source.authorityHeld,
    versionFenced: source.versionFenced,
    browserProof,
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
  const { family, client, browser, consent, token, clientSource, filters } =
    selectedOrgMcpGrantQuery(tx, accountId, grantId, clientId, orgId, options?.lock ?? 'share');
  const proof = {
    browserId: family.selectedSsoBrowserSessionId,
    connection: family.selectedSsoConnection,
    organization: family.selectedSsoOrganization,
    activation: consent.selectedSsoActivation,
  };
  if (options?.lock === 'update') {
    const [source] = await tx
      .select({
        ...proof,
        authTime: sql<string>`date_trunc('milliseconds', ${family.authTime})::text`,
      })
      .from(family)
      .innerJoin(clientSource, eq(clientSource.clientId, family.clientId))
      .innerJoin(consent, eq(consent.id, family.consentId))
      .leftJoin(token, eq(token.familyId, family.id))
      .innerJoin(accounts, and(eq(accounts.id, family.accountId), eq(accounts.status, 'active')))
      .where(filters)
      .for('update', { of: [family] });
    if (!source || source.browserId === null) return false;
    const browserProof = await selectedOrgSsoFromBrowser(
      tx,
      authority,
      source.browserId,
      accountId,
      source.authTime,
      orgId
    );
    return (
      browserProof !== null &&
      browserProof.connection === source.connection &&
      browserProof.organization === source.organization &&
      browserProof.activation === source.activation
    );
  }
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
    .innerJoin(clientSource, eq(clientSource.clientId, family.clientId))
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
  options?: { versionFenceChecked?: boolean; lockedBrowserProof?: OrgProof }
): Promise<boolean> {
  if (family.orgId === null) return true;
  if (
    !options?.versionFenceChecked &&
    (await authorityAnswerFenced(tx, family.accountId, authority))
  )
    return false;
  if (family.amr.includes('device_grant')) {
    if (options?.lockedBrowserProof && family.browserSessionId !== null)
      return browserSessionSatisfiesOrgSsoLocked(authority, {
        ssoConnectionId: options.lockedBrowserProof.connection,
        ssoOrganizationId: options.lockedBrowserProof.organization,
      });
    const requirement = selectedOrgSsoRequirement(authority);
    if (requirement === 'not_member') return false;
    if (requirement !== 'required') return true;
    return family.browserSessionId !== null
      ? await browserSessionSatisfiesOrgSsoById(
          tx,
          authority,
          family.browserSessionId,
          family.accountId
        )
      : false;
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
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso,
  serviceAccount: ServiceAccountMembership | null = null
): Promise<ThirdPartyRefreshResult> {
  const grant = await readThirdPartyRefresh(tx, input.tokenHash, true);
  if (grant) {
    const version =
      grant.orgId === null || authority === null || authority.kind === 'unavailable'
        ? undefined
        : authority.authorityVersion;
    const hold = await subjectHoldState(tx, grant.accountId, version);
    if (hold === 'temporary' || hold === 'fenced') orgAuthorityUnavailable();
    if (hold === 'held') return { outcome: 'invalid_grant', feedEntries: [] };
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
    // The locked read already joined the family and consent rows, so only a live family whose
    // consent still names it needs the approving browser session checked under a share lock.
    if (
      !grant.live ||
      grant.orgId === null ||
      !grant.consentMatchesFamily ||
      grant.browserSessionId === null
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
    const browserProof = await selectedOrgSsoFromBrowser(
      tx,
      authority,
      grant.browserSessionId,
      grant.accountId,
      grant.authTimeMillis,
      grant.orgId
    );
    if (
      browserProof === null ||
      browserProof.connection !== grant.connection ||
      browserProof.organization !== grant.organization ||
      browserProof.activation !== grant.consentActivation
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
  const proof = { connection: grant.connection, organization: grant.organization };
  if (grant.orgId === null) {
    if (
      !personalGrantSsoAllows(personal, proof, {
        flow: 'third_party_refresh',
        clientKind: 'third_party',
        grantId: grant.id,
      })
    )
      return { outcome: 'invalid_grant', feedEntries: [] };
  } else if (!originalConnectionLive(sessionSso, proof)) {
    // An organization-bound family keeps its original WorkOS connection check even where the
    // organization does not require SSO: disabling that connection revokes the grant.
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  const role = orgAuthorityRole(authority);
  if (!(await serviceAccountDelegationAdmitted(tx, grant.serviceAccountId, role, serviceAccount))) {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  const chosen = selectTokenScopes(grant.scopes, input, role);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };
  // Under the family lock: a token rotated moments ago waits, and keeps working once it may.
  if (grant.rotationRetryAfter !== null)
    return { outcome: 'slow_down', retryAfterSeconds: grant.rotationRetryAfter };

  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  const eventId = crypto.randomUUID();
  const eventJson = auditEventJson(
    eventId,
    {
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
    },
    new Date().toISOString()
  );
  const {
    rows: [rotated],
  } = await tx.execute<{ expiresAt: string }>(sql`
    WITH tombstone AS (
      INSERT INTO ${thirdPartyRotatedTokens} (token_key, family_id, family_expires_at)
      VALUES (
        encode(substring(${input.tokenHash}::bytea FROM 1 FOR 16), 'hex')::uuid,
        ${grant.id}::uuid,
        ${grant.expiresAt}::timestamptz
      )
      RETURNING token_key, family_id, family_expires_at
    ),
    rotated AS (
      UPDATE ${thirdPartyRefreshTokens} AS token
      SET token_hash = ${input.newTokenHash},
        issued_at = now(),
        idle_expires_at = least(
          now() + ${THIRD_PARTY_REFRESH_IDLE_INTERVAL},
          ${grant.expiresAt}::timestamptz
        )
      FROM tombstone
      WHERE token.family_id = tombstone.family_id
      RETURNING token.idle_expires_at
    ),
    audit AS (
      INSERT INTO ${auditEvents} (event_id, event_type, account_id, event)
      VALUES (${eventId}, ${'ai.kilo.uts.token.issued'}, ${grant.accountId}, ${eventJson}::jsonb)
      RETURNING event_id
    )
    SELECT rotated.idle_expires_at::text AS "expiresAt" FROM rotated
  `);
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
