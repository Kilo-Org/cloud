import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type UtsOrgRole,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { auditClientId } from '../../audit/write';
import { subjectNotRevoked } from '../../bff/session-queries';
import { IdentityStoreError, type UtsDb } from '../../db/client';
import {
  accounts,
  browserSessions,
  deviceCodes,
  deviceSessions,
  gatePasses,
  refreshGrants,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../../db/schema';
import { deviceSessionSsoOrganization } from '../../grants/codes';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../../grants/personal-sso';
import { endGrant } from '../../grants/end';
import { grantIssuanceAllowed } from '../../grants/limits';
import { consumeProof, grantAuthority, selectTokenScopes } from '../../grants/refresh-queries';
import type { OrgAuthorityAnswer } from '../../sso-authority/ports';
import { createThirdPartyRefresh } from '../../grants/third-party-family';
import { recordDeviceSignIn } from '../../notices/sign-in';
import { feedEntriesOfTransaction } from '../../revocation/store';
import { orgScopeRefusal } from '../../scopes/policy';
import { lockSubjectShared } from '../../subjects/authority-locks';
import {
  browserSessionSatisfiesOrgSsoById,
  cliOrgAuthorityIsCurrent,
  isCliOrgPermissionPolicy,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoRequirement,
} from '../../subjects/selected-sso';
import { declaresDeviceGrant } from '../../third-party/store';
import { base64url } from '../../token/credentials';
import { accessTokenLifetimeSeconds } from '../../token/mint';
import { bytes, col, requireInputs } from '../identity-settlement';
import type { DeviceExchangeInput, DeviceExchangeResult } from '../store';
import { writeSignInAudit } from '../store-effects';

const now = sql<string>`now()`;
const code = deviceCodes;
const grant = refreshGrants;
const DeviceAuthoritySchema = z.object({
  accountId: z.string(),
  authTime: z.string(),
  amr: z.array(z.string()).min(1),
});

async function tryLockSubjectShared(tx: UtsDb, subject: string): Promise<boolean> {
  const { rows } = await tx.execute<{ locked: boolean }>(
    sql`select pg_try_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${subject}::text, 0)) as locked`
  );
  return rows[0]?.locked === true;
}

/** Whether the subject still stands unrevoked as of `issued`, as `grants/codes.ts` asks it. */
async function subjectIsUnrevoked(tx: UtsDb, accountId: string, issued: SQL): Promise<boolean> {
  const [row] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), subjectNotRevoked(tx, accounts.id, issued)));
  return row !== undefined;
}

/**
 * The WorkOS organization the browser session behind the approving gate pass proved through SSO,
 * or null. The device session the exchange writes inherits it, so the issued token and every
 * refresh can carry `sso_org`.
 */
async function gatePassSsoOrganization(
  tx: UtsDb,
  gatePassId: string | null
): Promise<string | null> {
  if (gatePassId === null) return null;
  const [row] = await tx
    .select({ ssoOrganizationId: browserSessions.ssoOrganizationId })
    .from(gatePasses)
    .innerJoin(browserSessions, eq(browserSessions.id, gatePasses.browserSessionId))
    .where(eq(gatePasses.id, gatePassId));
  return row?.ssoOrganizationId ?? null;
}

/**
 * Whether the browser session behind the approving gate pass is still live, as
 * `grants/codes.ts` asks of an authorization code's issuing session: a code approved just
 * before that session ended (sign-out, Apple consent revocation) must not redeem into a new
 * long-lived grant. A pass with no browser session (a device-session approval) has no session
 * to lose. The share lock is taken after the subject lock and the code row, exactly where
 * `grants/codes.ts` takes its issuing-session share lock, before any grant row is written.
 */
async function gatePassBrowserSessionIsLive(
  tx: UtsDb,
  gatePassId: string | null
): Promise<boolean> {
  if (gatePassId === null) return true;
  const [pass] = await tx
    .select({ browserSessionId: gatePasses.browserSessionId })
    .from(gatePasses)
    .where(eq(gatePasses.id, gatePassId));
  if (pass === undefined || pass.browserSessionId === null) return true;
  const [liveSession] = await tx
    .select({ id: browserSessions.id })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, pass.browserSessionId),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.expiresAt, sql`now()`),
        gt(browserSessions.idleExpiresAt, sql`now()`)
      )
    )
    .for('share');
  return liveSession !== undefined;
}

/**
 * The device-exchange statement found an organization the pre-read could not answer for: the
 * approval committed after it. The caller rolls back, resolves the authority outside the
 * transaction and retries once, so a missing pre-read is never read as a personal grant.
 */
export class DeviceAuthorityPrefetchMissing extends Error {
  constructor(
    readonly accountId: string,
    readonly orgId: string,
    readonly requireSsoAuthority: boolean
  ) {
    super('the device grant authority was not prefetched');
  }
}

export async function exchangeDeviceCode(
  tx: UtsDb,
  input: DeviceExchangeInput,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<DeviceExchangeResult> {
  const { environment, deviceCodeHash, clientId, firstParty, refreshTokenHash } = input;
  requireInputs(environment, deviceCodeHash, clientId, refreshTokenHash);
  const refresh = bytes(refreshTokenHash);
  const hash = bytes(deviceCodeHash);
  // The subject is read unlocked first only to name its advisory lock; the locked select below
  // re-reads the row and decides. A reset takes the same lock exclusively and sweeps approved
  // codes, so this order means a reset that wins never blocks on the row this statement holds.
  const [subject] = await tx
    .select({ accountId: code.accountId })
    .from(code)
    .where(eq(code.deviceCodeHash, hash));
  if (!subject) return { outcome: 'invalid_grant', feedEntries: [] };
  if (subject.accountId !== null) await lockSubjectShared(tx, subject.accountId);
  const [stored] = await tx
    .select({
      id: code.id,
      clientId: code.clientId,
      status: code.status,
      accountId: code.accountId,
      gatePassId: code.gatePassId,
      scopes: code.scopes,
      orgId: code.orgId,
      selectedSsoConnection: code.selectedSsoConnection,
      selectedSsoOrganization: code.selectedSsoOrganization,
      selectedSsoActivation: code.selectedSsoActivation,
      authTime: code.authTime,
      amr: code.amr,
      grantId: code.grantId,
      jkt: code.dpopJkt,
      live: sql<boolean>`${code.expiresAt} > now()`,
      early: sql<boolean>`${code.lastPolledAt} > now() - make_interval(secs => ${code.pollIntervalSeconds})`,
    })
    .from(code)
    .where(eq(code.deviceCodeHash, hash))
    .for('update');
  if (!stored || stored.clientId !== clientId) return { outcome: 'invalid_grant', feedEntries: [] };
  if (subject.accountId === null && stored.accountId !== null) {
    if (!(await tryLockSubjectShared(tx, stored.accountId))) {
      throw new IdentityStoreError('retryable', {
        sqlState: '40001',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
    }
  }
  const retry = stored.status === 'consumed';
  if (!retry) {
    if (!stored.live) return { outcome: 'expired_token', feedEntries: [] };
    if (stored.status === 'denied') return { outcome: 'access_denied', feedEntries: [] };
    if (stored.status === 'pending') {
      if (stored.early) {
        // An early poll answers `slow_down` before its proof is consumed: a client that polls
        // ahead of its interval must not burn the proof its next in-interval poll needs. A
        // first-party early poll is completely read-only — spent or never-spent, it writes
        // nothing, so a duplicate of the first early poll cannot move `lastPolledAt` or grow
        // the interval (and the same proof still serves the due poll). A third-party poll
        // carries no DPoP proof and keeps the interval growth.
        if (firstParty === undefined) {
          await tx
            .update(code)
            .set({
              lastPolledAt: now,
              pollIntervalSeconds: sql`least(60, ${code.pollIntervalSeconds} + 5)`,
            })
            .where(eq(code.id, stored.id));
        }
        return { outcome: 'slow_down', feedEntries: [] };
      }
      // A consumed proof guards every in-interval poll, so a replayed proof cannot pass as a
      // live poll. A third-party poll carries no DPoP proof.
      if (firstParty !== undefined) {
        if (!(await consumeProof(tx, firstParty.proof)))
          return { outcome: 'dpop_replay', feedEntries: [] };
      }
      await tx.update(code).set({ lastPolledAt: now }).where(eq(code.id, stored.id));
      return { outcome: 'authorization_pending', feedEntries: [] };
    }
  }
  if (firstParty === undefined) {
    return await exchangeThirdPartyDeviceCode(
      tx,
      input,
      stored.id,
      stored.accountId,
      retry,
      authority,
      personal
    );
  }
  const { clientClass, device, grantId, proof } = firstParty;
  const jkt = bytes(proof.jkt);
  // A replay under another DPoP key proves nothing about the legitimate exchange: whoever
  // learned the device code string alone must not revoke the victim's grant with it. Only a
  // replay by the key the grant was bound to, yet no legitimate retry (the code expired or
  // the derived grant differs), ends the grant.
  if (retry && !stored.jkt?.equals(jkt)) return { outcome: 'invalid_grant', feedEntries: [] };
  if (retry && (!stored.live || stored.grantId !== grantId)) {
    const revoked =
      stored.grantId === null
        ? null
        : await endGrant(tx, 'first_party', stored.grantId, 'reuse_detected');
    if (revoked !== null) {
      await writeSignInAudit(
        tx,
        environment,
        'ai.kilo.uts.device_code.reused',
        6003,
        99,
        'denied',
        'grant revoked',
        revoked,
        {
          clientId: await auditClientId(clientId),
          deviceCodeId: stored.id,
          grantId: stored.grantId,
        }
      );
    }
    return {
      outcome: 'invalid_grant',
      feedEntries: revoked === null ? [] : await feedEntriesOfTransaction(tx),
      ...(revoked !== null ? { deniedAudited: true as const } : {}),
    };
  }

  // The first exchange mints a long-lived grant, so the approving browser session must still
  // be live; a retry of an exchange that already created its grant does not ask again.
  if (!retry && !(await gatePassBrowserSessionIsLive(tx, stored.gatePassId))) {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  if (!(await consumeProof(tx, proof))) return { outcome: 'dpop_replay', feedEntries: [] };
  const { accountId, authTime, amr } = DeviceAuthoritySchema.parse(stored);
  // The approval must still stand as of its own sign-in: a reset that committed after it refuses
  // the exchange even where the reset's sweep of approved codes is not visible on this row.
  if (!(await subjectIsUnrevoked(tx, accountId, sql`${authTime}::timestamptz`)))
    return { outcome: 'invalid_grant', feedEntries: [] };
  const [account] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (account?.status !== 'active') return { outcome: 'invalid_grant', feedEntries: [] };

  const orgId = stored.orgId;
  let orgRole: UtsOrgRole | null = null;
  if (orgId !== null) {
    // The approval committed after the authority pre-read: roll back and resolve it again, so an
    // organization-bound code is never redeemed as a personal grant.
    if (authority === null) throw new DeviceAuthorityPrefetchMissing(accountId, orgId, false);
    const granted = await grantAuthority(tx, accountId, authority);
    if (!granted.active) return { outcome: 'invalid_grant', feedEntries: [] };
    orgRole = granted.role;
    // A member whose role the requested scopes do not admit never mints, before the code is
    // consumed or any grant or audit row is written.
    if (orgScopeRefusal(stored.scopes, orgId, orgRole, utsScopeEntry) !== null)
      return { outcome: 'invalid_grant', feedEntries: [] };
    const orgProof = {
      connection: stored.selectedSsoConnection,
      organization: stored.selectedSsoOrganization,
    };
    if (selectedOrgSsoRequirement(authority) === 'not_member')
      return { outcome: 'invalid_grant', feedEntries: [] };
    // A CLI permission-policy grant keeps the strict single-connection predicate `/authorize`
    // issues it under; every other organization grant needs the proof its policy requires.
    const current = isCliOrgPermissionPolicy(clientId, orgId, stored.scopes)
      ? cliOrgAuthorityIsCurrent(authority, orgProof)
      : selectedOrgAuthorityIsCurrent(authority, orgProof);
    if (!current) return { outcome: 'invalid_grant', feedEntries: [] };
  }
  // A personal device code has no organization authority to re-check, so its selected proof
  // and the account's primary-email domain are checked here instead, before the code is
  // consumed or any grant is inserted (src/grants/personal-sso.ts).
  if (
    orgId === null &&
    !personalGrantSsoAllows(
      personal,
      {
        connection: stored.selectedSsoConnection,
        organization: stored.selectedSsoOrganization,
      },
      { flow: 'device_code', clientKind: 'first_party' }
    )
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  const chosen = selectTokenScopes(stored.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };

  let refreshExpiresAt: string;
  let previous: Buffer | undefined;
  // A retry reads the organization its device session recorded; the first exchange inherits it
  // from the approving browser session through the gate pass.
  const ssoOrganizationId = retry
    ? await deviceSessionSsoOrganization(tx, grantId)
    : await gatePassSsoOrganization(tx, stored.gatePassId);
  if (!retry) {
    if (!(await grantIssuanceAllowed(tx, accountId, clientId))) {
      return { outcome: 'grant_limit', feedEntries: [] };
    }
    const [consumed] = await tx
      .update(code)
      .set({ status: 'consumed', consumedAt: now, grantId, dpopJkt: jkt })
      .where(and(eq(code.id, stored.id), gt(code.expiresAt, sql`clock_timestamp()`)))
      .returning({ id: code.id });
    if (!consumed) return { outcome: 'expired_token', feedEntries: [] };
    const s = deviceSessions;
    const {
      rows: [session],
    } = await tx.execute<{ id: string }>(sql`
      insert into ${s} (${col(s.accountId)}, ${col(s.clientClass)}, ${col(s.deviceLabel)}, ${col(s.platform)},
        ${col(s.authTime)}, ${col(s.amr)}, ${col(s.clientIp)}, ${col(s.asn)}, ${col(s.country)}, ${col(s.city)},
        ${col(s.ssoOrganizationId)})
      values (${accountId}, ${clientClass}, ${device.label}, ${device.platform}, ${authTime}, ${sql.param(amr)}::uts.auth_method[],
        ${device.clientIp}, ${device.asn}, ${device.country}, ${device.city},
        ${ssoOrganizationId}) returning ${s.id}
    `);
    const idle = clientClass === 'desktop' ? sql`interval '30 days'` : sql`interval '60 days'`;
    const absolute =
      clientClass === 'desktop' ? sql`interval '180 days'` : sql`interval '365 days'`;
    const {
      rows: [issued],
    } = await tx.execute<{ idle_expires_at: string }>(sql`
      insert into ${grant} (${col(grant.id)}, ${col(grant.accountId)}, ${col(grant.deviceSessionId)}, ${col(grant.clientId)},
        ${col(grant.clientClass)}, ${col(grant.tokenHash)}, ${col(grant.dpopJkt)}, ${col(grant.allowedScopes)},
        ${col(grant.orgId)}, ${col(grant.idleExpiresAt)}, ${col(grant.expiresAt)},
        ${col(grant.selectedSsoConnection)}, ${col(grant.selectedSsoOrganization)}, ${col(grant.selectedSsoActivation)})
      values (${grantId}, ${accountId}, ${session.id}, ${clientId}, ${clientClass}, ${refresh}, ${jkt},
        ${sql.param(stored.scopes)}::uts.scope_set, ${orgId}, now() + ${idle}, now() + ${absolute},
        ${stored.selectedSsoConnection}, ${stored.selectedSsoOrganization}, ${stored.selectedSsoActivation})
      returning ${grant.idleExpiresAt}
    `);
    await recordDeviceSignIn(tx, {
      accountId,
      deviceSessionId: session.id,
      parentGrantId: null,
      dpopJkt: jkt,
    });
    refreshExpiresAt = issued.idle_expires_at;
  } else {
    const [current] = await tx
      .select({
        status: grant.status,
        tokenHash: grant.tokenHash,
        expires: sql<string>`least(${grant.idleExpiresAt}, ${grant.expiresAt})`,
      })
      .from(grant)
      .where(eq(grant.id, grantId))
      .for('update');
    if (current?.status !== 'active') return { outcome: 'invalid_grant', feedEntries: [] };
    // The refresh credential is derived from this code and this DPoP key, so a retry arrives with
    // the hash the grant already holds and writes nothing. Only a grant written under a different
    // derivation (a code approved before this rule) updates its stored hash here.
    if (!current.tokenHash.equals(refresh)) {
      await tx.update(grant).set({ tokenHash: refresh }).where(eq(grant.id, grantId));
    }
    refreshExpiresAt = current.expires;
    previous = current.tokenHash;
  }

  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeSignInAudit(
    tx,
    environment,
    retry ? 'ai.kilo.uts.token.issued' : 'ai.kilo.uts.grant.created',
    retry ? 6003 : 3002,
    1,
    'success',
    null,
    accountId,
    {
      grantType: 'device_code',
      clientId: await auditClientId(clientId),
      clientKind: 'first_party',
      grantId,
      deviceCodeId: stored.id,
      ...(previous
        ? {
            rotation: 'device_code_retry',
            previousRefreshRef: previous.toString('base64url').slice(0, 8),
          }
        : { gatePassId: stored.gatePassId }),
      refreshRef: refresh.toString('base64url').slice(0, 8),
      tokenRefs: tokenIds,
      scopes: chosen.scopes,
      audiences: chosen.audiences,
      tokenLifetimeSeconds: 600,
      org: orgId,
    }
  );
  return {
    outcome: 'issued',
    subjectId: accountId,
    grantId,
    orgRole,
    orgId,
    ssoOrganizationId,
    authTime: new Date(authTime),
    amr,
    tokenIds,
    scopes: chosen.scopes,
    refreshExpiresAt: new Date(refreshExpiresAt),
  };
}

async function exchangeThirdPartyDeviceCode(
  tx: UtsDb,
  input: DeviceExchangeInput,
  id: string,
  accountId: string | null,
  reused: boolean,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<DeviceExchangeResult> {
  const { environment, clientId, refreshTokenHash } = input;
  if (reused) {
    const endedAccount = await endGrant(tx, 'third_party', id, 'reuse_detected');
    if (endedAccount === null) return { outcome: 'invalid_grant', feedEntries: [] };
    await writeSignInAudit(
      tx,
      environment,
      'ai.kilo.uts.device_code.reused',
      6003,
      99,
      'denied',
      'grant revoked',
      endedAccount,
      {
        clientId: await auditClientId(clientId),
        deviceCodeId: id,
        grantId: id,
      }
    );
    return {
      outcome: 'invalid_grant',
      feedEntries: await feedEntriesOfTransaction(tx),
      deniedAudited: true,
    };
  }
  if (accountId === null) return { outcome: 'invalid_grant', feedEntries: [] };
  // Approval can hold the issuance lock while waiting for consent withdrawal, which locks families.
  const allowed = await grantIssuanceAllowed(tx, accountId, clientId, id);

  const familyTable = alias(thirdPartyGrantFamilies, 'family');
  const [family] = await tx
    .select({
      accountId: familyTable.accountId,
      orgId: familyTable.orgId,
      scopes: familyTable.scopes,
      authTime: familyTable.authTime,
      amr: familyTable.amr,
      browserSessionId: familyTable.selectedSsoBrowserSessionId,
      connection: familyTable.selectedSsoConnection,
      organization: familyTable.selectedSsoOrganization,
      ssoOrganizationId: familyTable.ssoOrganizationId,
      activation: thirdPartyConsents.selectedSsoActivation,
    })
    .from(familyTable)
    .innerJoin(thirdPartyClients, eq(thirdPartyClients.clientId, familyTable.clientId))
    .innerJoin(thirdPartyConsents, eq(thirdPartyConsents.id, familyTable.consentId))
    .where(
      and(
        eq(familyTable.id, id),
        eq(familyTable.accountId, accountId),
        eq(familyTable.clientId, clientId),
        eq(familyTable.status, 'active'),
        gt(familyTable.expiresAt, sql`clock_timestamp()`),
        eq(thirdPartyClients.status, 'active'),
        // A live metadata admission does not expire while redemption waits for quota.
        gt(thirdPartyClients.cacheExpiresAt, now),
        declaresDeviceGrant,
        eq(thirdPartyConsents.status, 'active')
      )
    )
    .for('update', { of: familyTable });
  if (!family) return { outcome: 'invalid_grant', feedEntries: [] };
  const { orgId, authTime, amr } = family;
  // A family approved from a session older than the subject's revocation never mints, exactly as
  // the first-party device exchange and the authorization-code exchange refuse it.
  if (!(await subjectIsUnrevoked(tx, accountId, sql`${authTime}::timestamptz`)))
    return { outcome: 'invalid_grant', feedEntries: [] };
  // An approval that committed after the pre-read leaves no authority for its organization. The
  // caller must roll back and resolve it: treating that as a personal grant would skip the
  // organization's live authority entirely.
  if (orgId !== null && authority === null) {
    throw new DeviceAuthorityPrefetchMissing(
      accountId,
      orgId,
      family.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)
    );
  }
  if (family.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)) {
    const proof =
      family.browserSessionId !== null && orgId !== null
        ? await selectedOrgSsoFromBrowser(
            tx,
            authority,
            family.browserSessionId,
            accountId,
            new Date(authTime).toISOString(),
            orgId
          )
        : null;
    if (
      !proof ||
      proof.connection !== family.connection ||
      proof.organization !== family.organization ||
      proof.activation !== family.activation
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
  }
  if (orgId !== null) {
    // The authorization-code contract stores the activation on the code; a device family carries
    // the browser session that approved it instead, so re-check that same session's SSO proof
    // against the organization's current connection (the join is activation-bound).
    const requirement = selectedOrgSsoRequirement(authority);
    if (
      requirement === 'not_member' ||
      (requirement === 'required' &&
        (family.browserSessionId === null ||
          !(await browserSessionSatisfiesOrgSsoById(
            tx,
            authority,
            family.browserSessionId,
            accountId
          ))))
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
  }
  // A personal third-party family has no organization authority to re-check, so its stored
  // proof and the account's primary-email domain are checked here instead, before the code
  // is consumed or any refresh token is created (src/grants/personal-sso.ts).
  if (
    orgId === null &&
    !personalGrantSsoAllows(
      personal,
      { connection: family.connection, organization: family.organization },
      { flow: 'device_code', clientKind: 'third_party' }
    )
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  const { active, role } = await grantAuthority(tx, accountId, authority);
  if (!active) return { outcome: 'invalid_grant', feedEntries: [] };
  const chosen = selectTokenScopes(family.scopes, input, role);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };

  if (!allowed) {
    const [live] = await tx
      .select({ id: code.id })
      .from(code)
      .where(and(eq(code.id, id), gt(code.expiresAt, sql`clock_timestamp()`)));
    return { outcome: live ? 'grant_limit' : 'expired_token', feedEntries: [] };
  }
  const [consumed] = await tx
    .update(code)
    .set({ status: 'consumed', consumedAt: now, grantId: id })
    .where(and(eq(code.id, id), gt(code.expiresAt, sql`clock_timestamp()`)))
    .returning({ id: code.id });
  if (!consumed) return { outcome: 'expired_token', feedEntries: [] };
  // Declaring the device grant also opts the client into refresh.
  const deadline = await createThirdPartyRefresh(tx, id, refreshTokenHash);
  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.grant.created',
    3002,
    1,
    'success',
    null,
    accountId,
    {
      grantType: 'device_code',
      clientId: await auditClientId(clientId),
      clientKind: 'third_party',
      grantId: id,
      deviceCodeId: id,
      refreshRef: base64url(refreshTokenHash.subarray(0, 6)),
      tokenRefs: tokenIds,
      scopes: chosen.scopes,
      audiences: chosen.audiences,
      tokenLifetimeSeconds: chosen.scopes.map(scope => String(accessTokenLifetimeSeconds(scope))),
      org: orgId,
    }
  );
  return {
    outcome: 'issued',
    grantId: id,
    subjectId: accountId,
    orgId,
    orgRole: role,
    // The organization the approving browser session proved, as the family stored it at approval;
    // every rotation reads the same column back.
    ssoOrganizationId: family.ssoOrganizationId,
    authTime: new Date(authTime),
    amr,
    tokenIds,
    scopes: chosen.scopes,
    refreshExpiresAt: new Date(deadline),
  };
}
