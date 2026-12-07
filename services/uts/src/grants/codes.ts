import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE as MOBILE_SCOPE,
  KILO_CLI_CLIENT_ID,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE as MCP_SCOPE,
  isKiloExtensionRedirect,
  isKiloExtensionReleaseRedirect,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorizationCodes,
  browserSessions,
  deviceSessions,
  orgMemberships,
  orgSsoPolicies,
  refreshGrants,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
} from '../db/schema';
import { recordDeviceSignIn } from '../notices/sign-in';
import { feedEntriesOfTransaction } from '../revocation/store';
import {
  CLI_ORG_PERMISSION_POLICY_SCOPE,
  cliOrgGrantAuthorityIsCurrent,
  isCliOrgPermissionPolicy,
  selectedCliOrgAuthority,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoIsCurrent,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';
import { base64url } from '../token/credentials';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { endGrant } from './end';
import { consumeProof, roleAllowsScopes, selectTokenScopes } from './refresh-queries';
import type { ExchangeCodeInput, ExchangeResult, IssueCodeInput, IssueCodeResult } from './store';

async function authority(
  tx: UtsDb,
  accountId: string,
  orgId: string | null,
  amr: readonly string[]
) {
  const [account] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  const [member] =
    orgId === null
      ? []
      : await tx
          .select({
            status: orgMemberships.status,
            role: orgMemberships.role,
            enforcement: orgSsoPolicies.enforcement,
          })
          .from(orgMemberships)
          .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, orgMemberships.orgId))
          .where(and(eq(orgMemberships.accountId, accountId), eq(orgMemberships.orgId, orgId)));
  return {
    active:
      account?.status === 'active' &&
      (orgId === null ||
        (member?.status === 'active' &&
          (member.enforcement !== 'required' || amr.includes('sso')))),
    role: member?.role ?? null,
  };
}

export async function issueCode(tx: UtsDb, input: IssueCodeInput): Promise<IssueCodeResult> {
  const { accountId, orgId, client, scopes, audiences, browserSessionId, redirectUri } = input;
  const mcp = scopes.includes(MCP_SCOPE);
  const mobile = orgId !== null && scopes.includes(MOBILE_SCOPE);
  const extension = client.clientId === 'kilo-extension' && orgId !== null;
  const cliOrg =
    orgId !== null && isCliOrgPermissionPolicy(client.clientId, orgId, scopes)
      ? await selectedCliOrgAuthority(tx, accountId, orgId)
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
  const requiresProof =
    mcp ||
    mobile ||
    (extension &&
      orgId !== null &&
      (await selectedOrgSsoRequirement(tx, accountId, orgId)) === 'required') ||
    cliOrg?.kind === 'required';
  const proof =
    requiresProof && browserSessionId !== null && orgId !== null
      ? await selectedOrgSsoFromBrowser(
          tx,
          browserSessionId,
          accountId,
          orgId,
          input.authTime.toISOString()
        )
      : null;
  if (requiresProof && proof === null) return { outcome: 'access_denied' };
  if (
    cliOrg?.kind === 'required' &&
    (proof?.activation !== cliOrg.activation ||
      proof.connection !== cliOrg.connection ||
      proof.organization !== cliOrg.organization)
  )
    return { outcome: 'access_denied' };
  if (mcp && proof?.activation !== consentActivation) return { outcome: 'consent_required' };

  const { active, role } = await authority(tx, accountId, orgId, input.amr);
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

export async function exchangeCode(tx: UtsDb, input: ExchangeCodeInput): Promise<ExchangeResult> {
  const { binding, codeHash, clientId, grantId, refreshTokenHash } = input;
  const key = sql`${authorizationCodes.codeHash} = ${codeHash}`;
  const selected =
    binding.kind === 'third_party'
      ? and(
          eq(authorizationCodes.clientId, clientId),
          sql`${authorizationCodes.scopes} = ARRAY[${MCP_SCOPE}]::text[]`
        )
      : clientId === 'kilo-extension'
        ? and(eq(authorizationCodes.clientId, clientId), isNotNull(authorizationCodes.orgId))
        : clientId === 'kilo-mobile'
          ? and(
              isNotNull(authorizationCodes.orgId),
              sql`${MOBILE_SCOPE} = ANY(${authorizationCodes.scopes})`
            )
          : clientId === KILO_CLI_CLIENT_ID
            ? and(
                eq(authorizationCodes.clientId, clientId),
                isNotNull(authorizationCodes.orgId),
                sql`${CLI_ORG_PERMISSION_POLICY_SCOPE} = ANY(${authorizationCodes.scopes})`
              )
            : undefined;
  let source: typeof authorizationCodes.$inferSelect | undefined;
  if (selected) {
    [source] = await tx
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
                source.browserSessionId,
                source.accountId,
                source.orgId,
                new Date(source.authTime).toISOString()
              )
            : null;
        if (
          !proof ||
          proof.connection !== source.selectedSsoConnection ||
          proof.organization !== source.selectedSsoOrganization ||
          proof.activation !== source.selectedSsoActivation
        )
          return { outcome: 'invalid_grant', feedEntries: [] };
      } else if (clientId === KILO_CLI_CLIENT_ID) {
        if (
          source.orgId === null ||
          !(await cliOrgGrantAuthorityIsCurrent(
            tx,
            source.accountId,
            source.orgId,
            source.selectedSsoConnection,
            source.selectedSsoOrganization,
            source.selectedSsoActivation
          ))
        ) {
          return { outcome: 'invalid_grant', feedEntries: [] };
        }
      } else if (source.orgId === null) {
        return { outcome: 'invalid_grant', feedEntries: [] };
      } else if (
        clientId === 'kilo-extension'
          ? !(await selectedOrgAuthorityIsCurrent(tx, source.accountId, source.orgId, {
              connection: source.selectedSsoConnection,
              organization: source.selectedSsoOrganization,
              activation: source.selectedSsoActivation,
            }))
          : !(await selectedOrgSsoIsCurrent(
              tx,
              source.accountId,
              source.orgId,
              source.selectedSsoConnection,
              source.selectedSsoOrganization,
              source.selectedSsoActivation
            ))
      ) {
        return { outcome: 'invalid_grant', feedEntries: [] };
      }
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
    binding.kind === 'first_party' &&
    !(await consumeProof(tx, Buffer.from(binding.proof.jkt), binding.proof.jti))
  ) {
    return { outcome: 'dpop_replay', feedEntries: [] };
  }
  const chosen = selectTokenScopes(code.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };
  const { active, role } = await authority(tx, code.accountId, code.orgId, code.amr);
  if (!active) return { outcome: 'invalid_grant', feedEntries: [] };
  if (binding.kind === 'third_party') {
    if (code.consentId === null) return { outcome: 'invalid_grant', feedEntries: [] };
    // Withdrawal updates this row before enumerating families; hold the lock through the insert.
    const consent = alias(thirdPartyConsents, 'consent');
    const [activeConsent] = await tx
      .select({ id: consent.id })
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
  }
  if (!roleAllowsScopes(chosen.scopes, role)) return { outcome: 'invalid_scope', feedEntries: [] };

  let deadline: string;
  if (!retry) {
    await tx
      .update(authorizationCodes)
      .set({ status: 'consumed', consumedAt: sql`now()`, grantId })
      .where(key);
    if (binding.kind === 'first_party') {
      const { clientClass, device } = binding;
      const idleDays = clientClass === 'desktop' ? 30 : 60;
      const maxDays = clientClass === 'desktop' ? 180 : 365;
      const { rows } = await tx.execute(sql`INSERT INTO ${deviceSessions} (
        account_id, client_class, device_label, platform, auth_time, amr, client_ip, asn, country, city
      ) VALUES (${code.accountId}, ${clientClass}, ${device.label}, ${device.platform}, ${code.authTime},
        ${sql.param(code.amr)}::uts.auth_method[], ${device.clientIp}, ${device.asn}, ${device.country}, ${device.city})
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
      await tx.execute(sql`INSERT INTO ${thirdPartyGrantFamilies} (
        id, account_id, client_id, consent_id, scopes, org_id, auth_time, amr, expires_at,
        selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization
      ) VALUES (${grantId}, ${code.accountId}, ${clientId}, ${code.consentId}, ${sql.param(code.scopes)}::text[],
        ${code.orgId}, ${code.authTime}, ${sql.param(code.amr)}::uts.auth_method[], now() + interval '90 days',
        ${source?.browserSessionId ?? null}, ${source?.selectedSsoConnection ?? null}, ${source?.selectedSsoOrganization ?? null})`);
      const inserted =
        await tx.execute(sql`INSERT INTO ${thirdPartyRefreshTokens} (family_id, token_hash, idle_expires_at)
        VALUES (${grantId}, ${refreshTokenHash}, now() + interval '30 days') RETURNING idle_expires_at::text AS deadline`);
      const idleExpiry: unknown = inserted.rows[0]?.deadline;
      if (typeof idleExpiry !== 'string')
        throw new Error('refresh token insert returned no deadline');
      deadline = idleExpiry;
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
    refreshExpiresAt: new Date(deadline),
    subjectId: code.accountId,
    orgId: code.orgId,
    orgRole: role,
    authTime: new Date(code.authTime),
    amr: code.amr,
    tokenIds,
    scopes: chosen.scopes,
  };
}
