import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { and, count, eq, exists, gt, isNull, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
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
import { revokeThirdPartyFamilies } from '../grants/end';
import { feedEntriesOfTransaction } from '../revocation/store';
import { lockAccount, lockSubjectShared } from '../subjects/authority-locks';
import {
  browserSessionProofMatches,
  type OrgAuthority,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import {
  assertAuthorityFence,
  browserSessionSatisfiesOrgSso,
  orgAuthorityUnavailable,
  selectedOrgSsoFromBrowser,
} from '../subjects/selected-sso';
import { claimDeniedAudit } from '../token/denied-audit';
import { recentSignInInterval, subjectNotRevoked } from '../bff/session-queries';
import type {
  GrantConsentInput,
  GrantConsentResult,
  WithdrawConsentInput,
  WithdrawConsentResult,
} from './store';

/**
 * The live session a token names, with its stored SSO proof checked against the live authority
 * the caller resolved (`sessionSso`): a disabled or rotated connection ends the session here,
 * and a missing or unavailable authority fails closed. Left out where no SSO port exists.
 */
async function readSession(tx: UtsDb, tokenHash: Uint8Array, sessionSso?: OrgAuthority | null) {
  const [session] = await tx
    .select({
      id: browserSessions.id,
      accountId: browserSessions.accountId,
      primaryEmail: accounts.primaryEmail,
      authTime: browserSessions.authTime,
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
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
  if (session && session.ssoConnectionId !== null && sessionSso !== undefined) {
    if (sessionSso === null || sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
    if (!browserSessionProofMatches(sessionSso, session)) return undefined;
  }
  return session;
}

export async function checkOrgConsentSso(
  tx: UtsDb,
  sessionTokenHash: Uint8Array,
  orgId: string,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
): Promise<'allowed' | 'org_denied' | 'no_session'> {
  const session = await readSession(tx, sessionTokenHash, sessionSso);
  if (!session) return 'no_session';
  if (authority === null || !browserSessionSatisfiesOrgSso(authority, session)) {
    return 'org_denied';
  }
  return 'allowed';
}

export async function grantConsent(
  tx: UtsDb,
  input: GrantConsentInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
): Promise<GrantConsentResult> {
  const {
    clientId,
    orgId,
    scopes,
    environment,
    serviceAccountId = null,
    resources = null,
    requiresReview = false,
  } = input;
  if (serviceAccountId !== null) await lockSubjectShared(tx, serviceAccountId);
  const session = await readSession(tx, input.sessionTokenHash, sessionSso);
  if (!session) return { outcome: 'no_session' };
  const [client] = await tx
    .select({ id: thirdPartyClients.clientId })
    .from(thirdPartyClients)
    .where(and(eq(thirdPartyClients.clientId, clientId), eq(thirdPartyClients.status, 'active')));
  if (!client) return { outcome: 'unknown_client' };
  await lockAccount(tx, session.accountId, 'no key update');
  // The prepared-hold half of the fence is subject-wide: run it for personal consent too, where
  // the version half is a no-op without an organization answer.
  await assertAuthorityFence(tx, session.accountId, authority);
  if (
    orgId !== null &&
    (authority === null || !browserSessionSatisfiesOrgSso(authority, session))
  ) {
    return { outcome: 'org_denied' };
  }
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
      AND selected_sso_activation IS NOT DISTINCT FROM ${selectedSso?.activation ?? null}::uuid
      AND service_account_id IS NOT DISTINCT FROM ${serviceAccountId}
      AND resources IS NOT DISTINCT FROM ${sql.param(resources)}::text[]
      AND status = 'active' FOR SHARE`);
  if (typeof rows[0]?.id === 'string') {
    return { outcome: 'granted', consentId: rows[0].id, ...(selectedSso && { selectedSso }) };
  }

  const [gate] = await tx
    .select({
      recent: sql<boolean>`${browserSessions.tokenHash} IS NOT NULL
      AND ${browserSessions.authTime} > now() - ${recentSignInInterval} AND ${browserSessions.authTime} <= now()`,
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
              gt(stepUps.completedAt, sql`now() - ${recentSignInInterval}`),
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
  await tx.execute(sql`INSERT INTO ${thirdPartyConsents} (id, account_id, client_id, org_id, scopes, gate_pass_id, selected_sso_activation, service_account_id, resources, requires_review)
    VALUES (${consentId}, ${session.accountId}, ${clientId}, ${orgId}, ${sql.param(scopes)}::text[], ${passId}, ${selectedSso?.activation ?? null}, ${serviceAccountId}, ${sql.param(resources)}::text[], ${requiresReview})`);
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
  input: WithdrawConsentInput,
  sessionSso?: OrgAuthority | null
): Promise<WithdrawConsentResult> {
  const session = await readSession(tx, input.sessionTokenHash, sessionSso);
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
  const ended = await revokeThirdPartyFamilies(
    tx,
    eq(thirdPartyGrantFamilies.consentId, input.consentId),
    'user_revoke'
  );
  const endedFamilies = ended.length;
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
