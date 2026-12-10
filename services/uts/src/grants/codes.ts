import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE as MOBILE_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE as MCP_SCOPE,
  isKiloExtensionRedirect,
  isKiloExtensionReleaseRedirect,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { subjectNotRevoked } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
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
import { feedEntriesOfTransaction } from '../revocation/store';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  browserSessionSatisfiesOrgSsoById,
  cliOrgAuthorityIsCurrent,
  isCliOrgPermissionPolicy,
  selectedCliOrgAuthority,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';
import { allowsRefreshGrant } from '../third-party/store';
import { base64url } from '../token/credentials';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { endGrant } from './end';
import { codeIssuanceAllowed, grantIssuanceAllowed } from './limits';
import {
  consumeProof,
  grantAuthority,
  roleAllowsScopes,
  selectTokenScopes,
} from './refresh-queries';
import type { ExchangeCodeInput, ExchangeResult, IssueCodeInput, IssueCodeResult } from './store';
import { createThirdPartyFamily, createThirdPartyRefresh } from './third-party-family';

/**
 * The shared half of the subject advisory lock `revokeSubject` takes exclusively. A statement that
 * holds it makes a reset wait until it commits, and a reset that already committed makes it see
 * the new revocation; either order, a credential approved before the reset cannot redeem after it.
 */
function lockSubjectShared(tx: UtsDb, subject: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${subject}::text, 0))`
  );
}

/**
 * Whether the subject still stands unrevoked as of `issued`: `subjectNotRevoked` is a WHERE-clause
 * predicate, so it runs here against the subject's own account row, the same way the session and
 * ticket statements read it. A reset stamps `revoked_before`, which refuses a credential approved
 * before it; a sign-in after the reset is newer than the stamp and passes.
 */
async function subjectIsUnrevoked(tx: UtsDb, accountId: string, issued: SQL): Promise<boolean> {
  const [row] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), subjectNotRevoked(tx, accounts.id, issued)));
  return row !== undefined;
}

export async function issueCode(
  tx: UtsDb,
  input: IssueCodeInput,
  authority: OrgAuthorityAnswer | null
): Promise<IssueCodeResult> {
  const { accountId, orgId, client, scopes, audiences, browserSessionId, redirectUri } = input;
  await lockSubjectShared(tx, accountId);
  if (!(await subjectIsUnrevoked(tx, accountId, sql`${input.authTime.toISOString()}::timestamptz`)))
    return { outcome: 'access_denied' };
  // A browser approval is only as live as the session that rendered it, so an ended or expired
  // session cannot mint a code even where the request needs no organization proof.
  if (browserSessionId !== null) {
    const [session] = await tx
      .select({ id: browserSessions.id })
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
  }
  const mcp = scopes.includes(MCP_SCOPE);
  const mobile = orgId !== null && scopes.includes(MOBILE_SCOPE);
  const extension = client.clientId === 'kilo-extension' && orgId !== null;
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
  if (cliOrg?.kind === 'open' && browserSessionId !== null) {
    const [live] = await tx
      .select({ id: browserSessions.id })
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.id, browserSessionId),
          eq(browserSessions.accountId, accountId),
          eq(browserSessions.status, 'active'),
          sql`now() < least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`,
          sql`date_trunc('milliseconds', ${browserSessions.authTime}) = ${input.authTime.toISOString()}::timestamptz`
        )
      )
      .for('share', { noWait: true });
    if (!live) return { outcome: 'access_denied' };
  }
  const firstParty = client.kind !== 'third_party';
  const clientKind = firstParty ? 'first_party' : 'third_party';
  const consentId = client.kind === 'third_party' ? client.consentId : null;
  if (
    mcp &&
    (firstParty || scopes.length !== 1 || audiences.length !== 1 || audiences[0] !== 'kilo-mcp')
  ) {
    return { outcome: 'invalid_scope' };
  }
  if (!(await codeIssuanceAllowed(tx, accountId, client.clientId))) {
    return { outcome: 'rate_limited' };
  }
  let consentActivation: string | null = null;
  if (mcp) {
    const { rows } =
      await tx.execute(sql`SELECT selected_sso_activation::text AS activation FROM ${thirdPartyConsents}
      WHERE id = ${consentId} AND account_id = ${accountId} AND client_id = ${client.clientId}
      AND org_id = ${orgId} AND status = 'active' AND scopes = ${sql.param(scopes)}::text[] FOR SHARE`);
    if (rows.length === 0) return { outcome: 'consent_required' };
    const row = rows[0];
    if (typeof row.activation === 'string') consentActivation = row.activation;
  }
  if (
    extension &&
    (!firstParty ||
      scopes.length !== 2 ||
      scopes[0] !== 'kilo-api:cloud-agent.sessions.read' ||
      scopes[1] !== 'kilo-api:cloud-agent.sessions.write' ||
      audiences.length !== 1 ||
      audiences[0] !== 'kilo-api' ||
      !(input.environment === 'production'
        ? isKiloExtensionReleaseRedirect(redirectUri)
        : input.environment === 'development' && isKiloExtensionRedirect(redirectUri)))
  )
    return { outcome: 'invalid_scope' };
  if (
    mobile &&
    (client.clientId !== 'kilo-mobile' ||
      !firstParty ||
      scopes.length !== 1 ||
      audiences.length !== 1 ||
      audiences[0] !== 'kilo-api' ||
      redirectUri !== 'com.kilocode.kiloapp:/oauth/callback')
  ) {
    return { outcome: 'invalid_scope' };
  }
  const orgRequired = selectedOrgSsoRequirement(authority) === 'required';
  const requiresProof = mcp || mobile || orgRequired || cliOrg?.kind === 'required';
  if (
    orgRequired &&
    (browserSessionId === null ||
      !(await browserSessionSatisfiesOrgSsoById(tx, authority, browserSessionId, accountId)))
  )
    return { outcome: 'access_denied' };
  const proof =
    requiresProof && browserSessionId !== null && orgId !== null
      ? await selectedOrgSsoFromBrowser(
          tx,
          authority,
          browserSessionId,
          accountId,
          input.authTime.toISOString(),
          orgId
        )
      : null;
  if (requiresProof && proof === null) return { outcome: 'access_denied' };
  if (
    cliOrg?.kind === 'required' &&
    (proof?.connection !== cliOrg.connection || proof?.organization !== cliOrg.organization)
  )
    return { outcome: 'access_denied' };
  if (mcp && proof?.activation !== consentActivation) return { outcome: 'consent_required' };

  const { active, role } = await grantAuthority(tx, accountId, authority);
  if (!active) return { outcome: 'access_denied' };
  if (!roleAllowsScopes(scopes, role)) return { outcome: 'invalid_scope' };
  if (consentId !== null) {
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
          sql`${thirdPartyConsents.scopes} @> ${sql.param(scopes)}::text[]`
        )
      );
    if (!consent) return { outcome: 'consent_required' };
  }
  await tx.execute(sql`INSERT INTO ${authorizationCodes} (
    code_hash, client_id, client_kind, account_id, browser_session_id, redirect_uri, resources, scopes,
    org_id, code_challenge, dpop_jkt, auth_time, amr, expires_at, consent_id,
    selected_sso_connection, selected_sso_organization, selected_sso_activation
  ) VALUES (${input.codeHash}, ${client.clientId}, ${clientKind}, ${accountId}, ${browserSessionId},
    ${redirectUri}, ${sql.param(audiences)}::uts.audience[], ${sql.param(scopes)}::text[], ${orgId},
    ${input.codeChallenge}, ${client.kind === 'first_party' ? client.dpopJkt : null}, ${input.authTime},
    ${sql.param(input.amr)}::uts.auth_method[], now() + interval '60 seconds', ${consentId},
    ${proof?.connection ?? null}, ${proof?.organization ?? null}, ${proof?.activation ?? null})`);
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
    },
  });
  return { outcome: 'issued', orgRole: role };
}

/**
 * The organization the browser session behind an authorization code proved through SSO, or null.
 * The device session the code creates inherits it, so a later refresh can emit `sso_org`.
 */
async function browserSessionSsoOrganization(
  tx: UtsDb,
  browserSessionId: string
): Promise<string | null> {
  const [session] = await tx
    .select({ ssoOrganizationId: browserSessions.ssoOrganizationId })
    .from(browserSessions)
    .where(eq(browserSessions.id, browserSessionId));
  return session?.ssoOrganizationId ?? null;
}

/** The organization the device session behind `grantId` recorded, for a retried code exchange. */
export async function deviceSessionSsoOrganization(
  tx: UtsDb,
  grantId: string
): Promise<string | null> {
  const [session] = await tx
    .select({ ssoOrganizationId: deviceSessions.ssoOrganizationId })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .where(eq(refreshGrants.id, grantId));
  return session?.ssoOrganizationId ?? null;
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
  authority: OrgAuthorityAnswer | null
): Promise<ExchangeResult> {
  const { binding, codeHash, clientId, grantId, refreshTokenHash } = input;
  const key = sql`${authorizationCodes.codeHash} = ${codeHash}`;
  const [identified] = await tx
    .select({ accountId: authorizationCodes.accountId, authTime: authorizationCodes.authTime })
    .from(authorizationCodes)
    .where(key);
  if (!identified) return { outcome: 'invalid_grant', feedEntries: [] };
  // The reset holds the exclusive subject lock and sweeps issued codes; this statement takes the
  // shared half first, so a code whose approval predates the reset cannot redeem after it and
  // cannot be swept while it redeems.
  await lockSubjectShared(tx, identified.accountId);
  if (
    !(await subjectIsUnrevoked(tx, identified.accountId, sql`${identified.authTime}::timestamptz`))
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  const selected =
    binding.kind === 'third_party'
      ? and(
          eq(authorizationCodes.clientId, clientId),
          sql`${authorizationCodes.scopes} = ARRAY[${MCP_SCOPE}]::text[]`
        )
      : and(eq(authorizationCodes.clientId, clientId), isNotNull(authorizationCodes.orgId));
  const [source] = await tx
    .select()
    .from(authorizationCodes)
    .where(and(key, selected))
    .for('update', binding.kind === 'third_party' ? undefined : { noWait: true });
  if (source) {
    if (binding.kind === 'third_party') {
      const proof =
        source.browserSessionId !== null && source.orgId !== null
          ? await selectedOrgSsoFromBrowser(
              tx,
              authority,
              source.browserSessionId,
              source.accountId,
              new Date(source.authTime).toISOString(),
              source.orgId
            )
          : null;
      if (
        !proof ||
        proof.connection !== source.selectedSsoConnection ||
        proof.organization !== source.selectedSsoOrganization ||
        proof.activation !== source.selectedSsoActivation
      )
        return { outcome: 'invalid_grant', feedEntries: [] };
    } else if (source.orgId !== null) {
      // A CLI permission-policy code keeps the strict predicate it was issued under: one live
      // connection with a verified domain, not merely a proof that names a live one.
      const current = isCliOrgPermissionPolicy(source.clientId, source.orgId, source.scopes)
        ? cliOrgAuthorityIsCurrent(authority, {
            connection: source.selectedSsoConnection,
            organization: source.selectedSsoOrganization,
          })
        : selectedOrgAuthorityIsCurrent(authority, {
            connection: source.selectedSsoConnection,
            organization: source.selectedSsoOrganization,
          });
      if (!current) return { outcome: 'invalid_grant', feedEntries: [] };
    } else {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
  }

  const [row] = await tx
    .select({
      code: authorizationCodes,
      fresh: sql<boolean>`${gt(authorizationCodes.expiresAt, sql`now()`)}`,
    })
    .from(authorizationCodes)
    .where(key)
    .for('update');
  if (!row) return { outcome: 'invalid_grant', feedEntries: [] };
  const { code, fresh } = row;
  const retry = code.status === 'consumed';
  const same =
    fresh &&
    code.clientId === clientId &&
    code.redirectUri === input.redirectUri &&
    code.codeChallenge === input.codeChallenge &&
    code.clientKind === binding.kind &&
    (binding.kind === 'first_party'
      ? code.dpopJkt?.equals(binding.proof.jkt) === true
      : code.dpopJkt === null);
  const codeRef = base64url(codeHash.subarray(0, 6));
  if (retry && (!same || code.grantId !== grantId || code.clientKind !== 'first_party')) {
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
  if (!same) return { outcome: 'invalid_grant', feedEntries: [] };
  if (
    binding.kind === 'third_party' &&
    code.orgId !== null &&
    !selectedOrgAuthorityIsCurrent(authority, {
      connection: code.selectedSsoConnection,
      organization: code.selectedSsoOrganization,
    })
  ) {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  if (
    binding.kind === 'first_party' &&
    !(await consumeProof(tx, Buffer.from(binding.proof.jkt), binding.proof.jti))
  ) {
    return { outcome: 'dpop_replay', feedEntries: [] };
  }
  const chosen = selectTokenScopes(code.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };
  const { active, role } = await grantAuthority(tx, code.accountId, authority);
  if (!active) return { outcome: 'invalid_grant', feedEntries: [] };

  if (!roleAllowsScopes(chosen.scopes, role)) return { outcome: 'invalid_scope', feedEntries: [] };

  let deadline: string | null;
  /** The SSO organization the interactive sign-in proved; null for any other grant. */
  let ssoOrganizationId: string | null = null;
  if (!retry) {
    if (binding.kind === 'first_party') {
      if (!(await grantIssuanceAllowed(tx, code.accountId, clientId))) {
        return { outcome: 'grant_limit', feedEntries: [] };
      }
      if (!(await consumeFreshCode(tx, key, grantId))) {
        return { outcome: 'invalid_grant', feedEntries: [] };
      }
      const { clientClass, device } = binding;
      const idleDays = clientClass === 'desktop' ? 30 : 60;
      const maxDays = clientClass === 'desktop' ? 180 : 365;
      ssoOrganizationId =
        code.browserSessionId === null
          ? null
          : await browserSessionSsoOrganization(tx, code.browserSessionId);
      const { rows } = await tx.execute(sql`INSERT INTO ${deviceSessions} (
        account_id, client_class, device_label, platform, auth_time, amr, client_ip, asn, country, city,
        sso_organization_id
      ) VALUES (${code.accountId}, ${clientClass}, ${device.label}, ${device.platform}, ${code.authTime},
        ${sql.param(code.amr)}::uts.auth_method[], ${device.clientIp}, ${device.asn}, ${device.country}, ${device.city},
        ${ssoOrganizationId})
      RETURNING id`);
      const sessionId: unknown = rows[0]?.id;
      if (typeof sessionId !== 'string') throw new Error('device session insert returned no ID');
      const inserted = await tx.execute(sql`INSERT INTO ${refreshGrants} (
        id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt, allowed_scopes,
        org_id, idle_expires_at, expires_at, selected_sso_connection, selected_sso_organization, selected_sso_activation
      ) VALUES (${grantId}, ${code.accountId}, ${sessionId}, ${clientId}, ${clientClass}, ${refreshTokenHash},
        ${binding.proof.jkt}, ${sql.param(code.scopes)}::text[], ${code.orgId}, now() + make_interval(days => ${idleDays}),
        now() + make_interval(days => ${maxDays}), ${source?.selectedSsoConnection ?? null},
        ${source?.selectedSsoOrganization ?? null}, ${source?.selectedSsoActivation ?? null}) RETURNING idle_expires_at::text AS deadline`);
      await recordDeviceSignIn(tx, {
        accountId: code.accountId,
        deviceSessionId: sessionId,
        parentGrantId: null,
        dpopJkt: Buffer.from(binding.proof.jkt),
      });
      const idleExpiry: unknown = inserted.rows[0]?.deadline;
      if (typeof idleExpiry !== 'string')
        throw new Error('refresh grant insert returned no deadline');
      deadline = idleExpiry;
    } else {
      if (code.consentId === null) return { outcome: 'invalid_grant', feedEntries: [] };
      // Withdrawal updates this row before enumerating families; hold the lock through the insert.
      const consent = alias(thirdPartyConsents, 'consent');
      const [activeConsent] = await tx
        .select({
          id: consent.id,
          refreshToken: allowsRefreshGrant,
        })
        .from(consent)
        .innerJoin(thirdPartyClients, eq(thirdPartyClients.clientId, consent.clientId))
        .where(
          and(
            eq(consent.id, code.consentId),
            eq(consent.status, 'active'),
            eq(thirdPartyClients.status, 'active'),
            sql`${consent.scopes} @> ${sql.param(code.scopes)}::text[]`
          )
        )
        .for('share', { of: consent });
      if (!activeConsent) return { outcome: 'invalid_grant', feedEntries: [] };
      if (!(await grantIssuanceAllowed(tx, code.accountId, clientId))) {
        return { outcome: 'grant_limit', feedEntries: [] };
      }
      if (!(await consumeFreshCode(tx, key, grantId))) {
        return { outcome: 'invalid_grant', feedEntries: [] };
      }
      const codeOrgSso =
        code.orgId !== null &&
        code.browserSessionId !== null &&
        code.selectedSsoConnection !== null &&
        code.selectedSsoOrganization !== null;
      await createThirdPartyFamily(tx, {
        refreshable: activeConsent.refreshToken,
        id: grantId,
        accountId: code.accountId,
        clientId,
        consentId: activeConsent.id,
        scopes: code.scopes,
        orgId: code.orgId,
        authTime: code.authTime,
        amr: code.amr,
        selectedSsoBrowserSessionId: codeOrgSso ? code.browserSessionId : null,
        selectedSsoConnection: codeOrgSso ? code.selectedSsoConnection : null,
        selectedSsoOrganization: codeOrgSso ? code.selectedSsoOrganization : null,
      });
      deadline = activeConsent.refreshToken
        ? await createThirdPartyRefresh(tx, grantId, refreshTokenHash)
        : null;
    }
  } else {
    const [grant] = await tx
      .select({
        deadline: sql<string>`least(${refreshGrants.idleExpiresAt}, ${refreshGrants.expiresAt})`,
      })
      .from(refreshGrants)
      .where(
        and(
          eq(refreshGrants.id, grantId),
          eq(refreshGrants.status, 'active'),
          sql`${refreshGrants.tokenHash} = ${refreshTokenHash}`
        )
      );
    if (!grant) return { outcome: 'invalid_grant', feedEntries: [] };
    deadline = grant.deadline;
    if (binding.kind === 'first_party') {
      ssoOrganizationId = await deviceSessionSsoOrganization(tx, grantId);
    }
  }

  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: retry ? 'ai.kilo.uts.token.issued' : 'ai.kilo.uts.grant.created',
    classUid: retry ? 6003 : 3002,
    activityId: 1,
    outcome: 'success',
    accountId: code.accountId,
    attributes: {
      grantType: 'authorization_code',
      clientId: await auditClientId(code.clientId),
      clientKind: code.clientKind,
      grantId,
      rotation: retry ? 'code_retry' : undefined,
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
    subjectId: code.accountId,
    orgId: code.orgId,
    ssoOrganizationId,
    orgRole: role,
    authTime: new Date(code.authTime),
    amr: code.amr,
    tokenIds,
    scopes: chosen.scopes,
  };
}
