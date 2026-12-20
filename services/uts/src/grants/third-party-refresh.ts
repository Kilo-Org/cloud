import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorityHolds,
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

export type SelectedOrgMcpGrantState = {
  amr: readonly string[];
  browserSessionId: string | null;
  connection: string | null;
  organization: string | null;
  authorityHeld: boolean;
  versionFenced: boolean;
  /** The browser-session SSO proof the gate already share-locked and verified. */
  lockedBrowserSession: {
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
  };
};

/**
 * Reads the organization-pending MCP grant under its family lock and verifies its browser-session
 * SSO proof. Returns the verified state so a caller that must also decide the exchange can reuse
 * the locked family and browser proof instead of re-reading them. Returns null when the grant is
 * not current.
 */
export async function readSelectedOrgMcpGrant(
  tx: UtsDb,
  authority: OrgAuthorityAnswer | null,
  accountId: string,
  grantId: string,
  clientId: string,
  orgId: string | null,
  options?: { lock?: 'share' | 'update'; checkAuthorityHold?: boolean }
): Promise<SelectedOrgMcpGrantState | null> {
  if (orgId === null) return null;
  if (await authorityAnswerFenced(tx, accountId, authority)) return null;
  const authorityVersion =
    authority === null || authority.kind === 'unavailable' ? undefined : authority.authorityVersion;
  const family = alias(thirdPartyGrantFamilies, 'family');
  const client = alias(thirdPartyClients, 'client');
  const consent = thirdPartyConsents;
  const token = thirdPartyRefreshTokens;
  const scopes = [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE];
  // The denied-audit claim updates the family row, so a caller that may refuse the grant must
  // hold the family exclusively before it reaches that claim. The shared client row is only
  // read, never updated, so it keeps its shared lock inside the join instead of being upgraded
  // globally for every MCP client.
  const clientSource =
    options?.lock === 'update'
      ? tx
          .select({ clientId: client.clientId, status: client.status })
          .from(client)
          .where(eq(client.clientId, clientId))
          .for('share', { of: [client] })
          .as('locked_client')
      : client;
  const sourceQuery = tx
    .select({
      browserId: family.selectedSsoBrowserSessionId,
      connection: family.selectedSsoConnection,
      organization: family.selectedSsoOrganization,
      activation: consent.selectedSsoActivation,
      authTime: sql<string>`date_trunc('milliseconds', ${family.authTime})::text`,
      amr: family.amr,
      authorityHeld: options?.checkAuthorityHold
        ? sql<boolean>`exists (
            select 1 from ${authorityHolds}
            where ${authorityHolds.subject} = ${accountId} and ${authorityHolds.state} = 'prepared'
          )`
        : sql<boolean>`false`,
      versionFenced:
        options?.checkAuthorityHold && authorityVersion !== undefined
          ? sql<boolean>`exists (
              select 1 from ${subjectOperations}
              where ${subjectOperations.target} = ${accountId}
                and ${subjectOperations.sourceVersion} > ${String(authorityVersion)}::bigint
            )`
          : sql<boolean>`false`,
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
    );
  const [source] = await (options?.lock === 'update'
    ? sourceQuery.for('update', { of: [family] })
    : sourceQuery.for('share', { of: [family, client] }));
  if (!source || source.browserId === null) return null;
  const browser = await selectedOrgSsoFromBrowser(
    tx,
    authority,
    source.browserId,
    accountId,
    source.authTime,
    orgId
  );
  if (
    browser === null ||
    browser.connection !== source.connection ||
    browser.organization !== source.organization ||
    browser.activation !== source.activation
  )
    return null;
  return {
    amr: source.amr,
    browserSessionId: source.browserId,
    connection: source.connection,
    organization: source.organization,
    authorityHeld: source.authorityHeld,
    versionFenced: source.versionFenced,
    lockedBrowserSession: {
      ssoConnectionId: browser.connection,
      ssoOrganizationId: browser.organization,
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
  options?: { lock?: 'share' | 'update' }
): Promise<boolean> {
  return (
    (await readSelectedOrgMcpGrant(tx, authority, accountId, grantId, clientId, orgId, options)) !==
    null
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
    if (options?.lockedBrowserSession !== undefined)
      return browserSessionSatisfiesOrgSsoLocked(authority, options.lockedBrowserSession);
    return browserSessionSatisfiesOrgSsoById(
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
        grant.orgId
      ))
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
  }
  if (!grant.live || grant.clientId !== input.clientId)
    return { outcome: 'invalid_grant', feedEntries: [] };
  authorityForBoundRow(grant.orgId, authority);
  if (!(await familyOrgAuthorityIsCurrent(tx, grant, authority)))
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
