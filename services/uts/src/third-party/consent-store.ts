import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { and, count, eq, exists, gt, isNull, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  gatePasses,
  notices,
  stepUps,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../db/schema';
import { endGrant } from '../grants/end';
import { feedEntriesOfTransaction } from '../revocation/store';
import { lockAccount } from '../subjects/authority-locks';
import type { OrgsDirectory, SsoAuthority } from '../sso-authority/ports';
import {
  orgMembershipOf,
  proofMatches,
  ssoAuthorityForOrganization,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import { selectedOrgSsoFromBrowser } from '../subjects/selected-sso';
import { claimDeniedAudit } from '../token/denied-audit';
import { subjectNotRevoked } from '../bff/session-queries';
import type {
  GrantConsentInput,
  GrantConsentResult,
  WithdrawConsentInput,
  WithdrawConsentResult,
} from './store';

async function readSession(tx: UtsDb, tokenHash: Uint8Array) {
  const [session] = await tx
    .select({
      id: browserSessions.id,
      accountId: browserSessions.accountId,
      primaryEmail: accounts.primaryEmail,
      authTime: browserSessions.authTime,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(
      and(
        sql`${browserSessions.tokenHash} = ${tokenHash}`,
        eq(browserSessions.status, 'active'),
        eq(accounts.status, 'active'),
        gt(browserSessions.expiresAt, sql`now()`),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        subjectNotRevoked(tx, browserSessions.accountId, browserSessions.createdAt)
      )
    );
  return session;
}

/**
 * The live proof a browser session carries for an organization, read before the grant's
 * transaction so the organization's authority can be resolved outside it.
 */
export type SessionProof = {
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
};

/**
 * A failed live read on the consent path: the page shows its try-again state instead of granting
 * or refusing on a guess.
 */
function consentAuthorityUnavailable() {
  return new IdentityStoreError('retryable', {
    sqlState: '40001',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

/**
 * Whether the account may grant a consent for `orgId`: the organization is in its live Web list,
 * and a policy that requires SSO is satisfied by the session's own WorkOS proof. The caller reads
 * the session before its transaction; a read that failed throws retryable instead of granting.
 */
export async function consentOrgAllowed(
  orgs: OrgsDirectory | null,
  sso: SsoAuthority | null,
  input: { orgId: string | null; accountId: string | null; proof: SessionProof }
): Promise<boolean> {
  if (input.orgId === null) return true;
  if (input.accountId === null || orgs === null || sso === null) return false;
  const membership = await orgMembershipOf(orgs, input.accountId, input.orgId);
  if (membership.kind === 'unavailable') throw consentAuthorityUnavailable();
  if (membership.kind !== 'ok') return false;
  if (membership.organization.ssoEnforcement !== 'required') return true;
  const authority = await ssoAuthorityForOrganization(sso, input.orgId);
  if (authority.kind === 'unavailable') throw consentAuthorityUnavailable();
  return proofMatches(authority, {
    connection: input.proof.ssoConnectionId,
    organization: input.proof.ssoOrganizationId,
  });
}

export async function grantConsent(
  tx: UtsDb,
  input: GrantConsentInput,
  orgAllowed: boolean,
  authority: OrgAuthorityAnswer | null
): Promise<GrantConsentResult> {
  const { clientId, orgId, scopes, environment } = input;
  const session = await readSession(tx, input.sessionTokenHash);
  if (!session) return { outcome: 'no_session' };
  const [client] = await tx
    .select({ id: thirdPartyClients.clientId })
    .from(thirdPartyClients)
    .where(and(eq(thirdPartyClients.clientId, clientId), eq(thirdPartyClients.status, 'active')));
  if (!client) return { outcome: 'unknown_client' };
  await lockAccount(tx, session.accountId, 'no key update');
  if (orgId !== null && !orgAllowed) return { outcome: 'org_denied' };
  let selectedSso = null;
  if (scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)) {
    if (orgId === null || scopes.length !== 1) return { outcome: 'org_denied' };
    selectedSso = await selectedOrgSsoFromBrowser(
      tx,
      authority,
      session.id,
      session.accountId,
      new Date(session.authTime).toISOString(),
      orgId
    );
    if (!selectedSso) return { outcome: 'org_denied' };
  }

  const { rows } = await tx.execute(sql`SELECT id FROM ${thirdPartyConsents}
    WHERE account_id = ${session.accountId} AND client_id = ${clientId}
      AND org_id IS NOT DISTINCT FROM ${orgId}::uuid AND scopes = ${sql.param(scopes)}::text[]
      AND selected_sso_activation IS NOT DISTINCT FROM ${selectedSso?.activation ?? null}::uuid AND status = 'active' FOR SHARE`);
  if (typeof rows[0]?.id === 'string') {
    return { outcome: 'granted', consentId: rows[0].id, ...(selectedSso && { selectedSso }) };
  }

  const [gate] = await tx
    .select({
      recent: sql<boolean>`${browserSessions.tokenHash} IS NOT NULL
      AND ${browserSessions.authTime} > now() - interval '10 minutes' AND ${browserSessions.authTime} <= now()`,
      passkey: sql<boolean>`${exists(
        tx
          .select({ accountId: stepUps.accountId })
          .from(stepUps)
          .where(
            and(
              eq(stepUps.accountId, session.accountId),
              eq(stepUps.browserSessionId, session.id),
              isNull(stepUps.deviceSessionId),
              eq(stepUps.purpose, 'gate'),
              gt(stepUps.completedAt, sql`now() - interval '10 minutes'`),
              gt(stepUps.expiresAt, sql`now()`)
            )
          )
      )}`,
    })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, session.id),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`)
      )
    );
  const checks = [
    ...(gate?.recent ? ['recent_sign_in'] : []),
    ...(gate?.passkey ? ['passkey'] : []),
  ];
  if (checks.length === 0) {
    if (await claimDeniedAudit(tx, 'confidential_web', session.id))
      await writeAuditEvent(tx, {
        environment,
        type: 'ai.kilo.uts.gate.refused',
        classUid: 3001,
        activityId: 99,
        outcome: 'denied',
        outcomeDetail: 'sign-in or passkey check required',
        accountId: session.accountId,
        attributes: { action: 'third_party_approve', tier: 'b', sessionId: session.id },
      });
    return { outcome: 'gate_required' };
  }

  const consentId = crypto.randomUUID();
  const gatePass = await tx.execute(sql`INSERT INTO ${gatePasses} (
    account_id, browser_session_id, tier, action, satisfied_by, expires_at, status, consumed_at
  ) VALUES (${session.accountId}, ${session.id}, 'b', 'third_party_approve',
    ${sql.param(checks)}::uts.gate_check[], now() + interval '10 minutes', 'consumed', now()) RETURNING id`);
  const passId: unknown = gatePass.rows[0]?.id;
  if (typeof passId !== 'string') throw new Error('consent gate insert returned no ID');
  await tx.execute(sql`INSERT INTO ${thirdPartyConsents} (id, account_id, client_id, org_id, scopes, gate_pass_id, selected_sso_activation)
    VALUES (${consentId}, ${session.accountId}, ${clientId}, ${orgId}, ${sql.param(scopes)}::text[], ${passId}, ${selectedSso?.activation ?? null})`);
  const clientRef = await auditClientId(clientId);
  const eventId = await writeAuditEvent(tx, {
    environment,
    type: 'ai.kilo.uts.consent.granted',
    classUid: 3002,
    activityId: 1,
    outcome: 'success',
    accountId: session.accountId,
    attributes: {
      clientId: clientRef,
      clientKind: 'third_party',
      consentId,
      gatePassId: passId,
      gateChecks: checks,
      scopes,
      org: orgId,
      sessionId: session.id,
    },
  });
  await tx.execute(sql`INSERT INTO ${notices} (account_id, kind, details, audit_event_id)
    VALUES (${session.accountId}, 'third_party_client_approved', ${JSON.stringify({ clientId: clientRef })}::jsonb, ${eventId})`);
  return { outcome: 'granted', consentId, ...(selectedSso && { selectedSso }) };
}

export async function withdrawConsent(
  tx: UtsDb,
  input: WithdrawConsentInput
): Promise<WithdrawConsentResult> {
  const session = await readSession(tx, input.sessionTokenHash);
  if (!session) return { outcome: 'no_session' };
  if (input.expectedAccountId !== undefined && session.accountId !== input.expectedAccountId) {
    return { outcome: 'wrong_account', primaryEmail: session.primaryEmail };
  }
  const [withdrawn] = await tx
    .update(thirdPartyConsents)
    .set({ status: 'revoked', revokedAt: sql`now()` })
    .where(
      and(
        eq(thirdPartyConsents.id, input.consentId),
        eq(thirdPartyConsents.accountId, session.accountId),
        eq(thirdPartyConsents.status, 'active')
      )
    )
    .returning({ clientId: thirdPartyConsents.clientId });
  if (!withdrawn) return { outcome: 'not_found' };
  const families = await tx
    .select({ id: thirdPartyGrantFamilies.id })
    .from(thirdPartyGrantFamilies)
    .where(
      and(
        eq(thirdPartyGrantFamilies.consentId, input.consentId),
        eq(thirdPartyGrantFamilies.status, 'active')
      )
    )
    .orderBy(thirdPartyGrantFamilies.id)
    .for('update');
  let endedFamilies = 0;
  for (const family of families) {
    if ((await endGrant(tx, 'third_party', family.id, 'user_revoke')) !== null) endedFamilies++;
  }
  const [remaining] = await tx
    .select({ size: count() })
    .from(thirdPartyConsents)
    .where(
      and(
        eq(thirdPartyConsents.accountId, session.accountId),
        eq(thirdPartyConsents.clientId, withdrawn.clientId),
        eq(thirdPartyConsents.status, 'active')
      )
    );
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.consent.withdrawn',
    classUid: 3002,
    activityId: 4,
    outcome: 'success',
    accountId: session.accountId,
    attributes: {
      clientId: await auditClientId(withdrawn.clientId),
      clientKind: 'third_party',
      consentId: input.consentId,
      endedFamilies,
      sessionId: session.id,
    },
  });
  return {
    outcome: 'withdrawn',
    endedFamilies,
    remainingForClient: remaining.size,
    feedEntries: await feedEntriesOfTransaction(tx),
  };
}
