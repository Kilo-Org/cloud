import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { and, count, eq, gt, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent, writeAuditEventWithNotice } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  gatePasses,
  stepUps,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../db/schema';
import { revokeThirdPartyFamilies } from '../grants/end';
import { feedEntriesOfTransaction } from '../revocation/store';
import { lockAccount } from '../subjects/authority-locks';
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
async function readSession(
  tx: UtsDb,
  tokenHash: Uint8Array,
  sessionSso?: OrgAuthority | null,
  clientId?: string
) {
  const [session] = await tx
    .select({
      id: browserSessions.id,
      accountId: browserSessions.accountId,
      primaryEmail: accounts.primaryEmail,
      authTime: browserSessions.authTime,
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
      clientActive:
        clientId === undefined
          ? sql<boolean>`true`
          : sql<boolean>`EXISTS (SELECT 1 FROM ${thirdPartyClients}
              WHERE ${thirdPartyClients.clientId} = ${clientId}
                AND ${thirdPartyClients.status} = 'active')`,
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
  const session = await readSession(tx, input.sessionTokenHash, sessionSso, clientId);
  if (!session) return { outcome: 'no_session' };
  if (!session.clientActive) return { outcome: 'unknown_client' };
  const [lockedAccount] = await lockAccount(tx, session.accountId, 'no key update');
  // The prepared-hold half of the fence is subject-wide: run it for personal consent too, where
  // the version half is a no-op without an organization answer.
  await assertAuthorityFence(tx, session.accountId, authority);
  if (lockedAccount?.status !== 'active') return { outcome: 'no_session' };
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

  const { rows } = await tx.execute<{
    session_active?: boolean;
    client_active?: boolean;
    existing_consent_id?: string | null;
    existing_requires_review?: boolean | null;
    recent?: boolean | null;
    passkey?: boolean | null;
  }>(sql`
    -- Materialized so the shared row locks are taken in these CTEs rather than inlined into the
    -- scalar subqueries the outer SELECT uses to read the consent id and gate checks. A
    -- concurrent sign-out or client block conflicts with FOR SHARE and EvalPlanQual re-checks
    -- the live predicates after it commits.
    WITH live_session AS MATERIALIZED (
      SELECT 1 AS active
      FROM ${browserSessions}
      WHERE ${browserSessions.id} = ${session.id}
        AND ${browserSessions.status} = 'active'
        AND ${browserSessions.idleExpiresAt} > now()
        AND ${browserSessions.expiresAt} > now()
        AND ${subjectNotRevoked(tx, browserSessions.accountId, browserSessions.createdAt)}
      FOR SHARE
    ),
    live_client AS MATERIALIZED (
      SELECT 1 AS active
      FROM ${thirdPartyClients}
      WHERE ${thirdPartyClients.clientId} = ${clientId}
        AND ${thirdPartyClients.status} = 'active'
      FOR SHARE
    ),
    -- Materialized so the row lock is taken in this CTE rather than inlined into the
    -- scalar subquery. Reads any active row on the unique key (including requires_review)
    -- so review-required approvals enforce Tier B and update the active row in place without
    -- tripping third_party_consents_active_resources_key (23505).
    existing_consent AS MATERIALIZED (
      SELECT id, requires_review FROM ${thirdPartyConsents}
      WHERE account_id = ${session.accountId} AND client_id = ${clientId}
        AND org_id IS NOT DISTINCT FROM ${orgId}::uuid AND scopes = ${sql.param(scopes)}::text[]
        AND selected_sso_activation IS NOT DISTINCT FROM ${selectedSso?.activation ?? null}::uuid
        AND service_account_id IS NOT DISTINCT FROM ${serviceAccountId}
        AND resources IS NOT DISTINCT FROM ${sql.param(resources)}::text[]
        AND status = 'active' FOR UPDATE
    ),
    gate AS (
      SELECT
        token_hash IS NOT NULL
          AND auth_time > now() - ${recentSignInInterval}
          AND auth_time <= now() AS recent,
        EXISTS (
          SELECT 1 FROM ${stepUps}
          WHERE account_id = ${session.accountId}
            AND browser_session_id = ${session.id}
            AND device_session_id IS NULL
            AND purpose = 'gate'
            AND completed_at > now() - ${recentSignInInterval}
            AND expires_at > now()
        ) AS passkey
      FROM ${browserSessions}
      WHERE id = ${session.id}
        AND status = 'active'
        AND idle_expires_at > now()
        AND expires_at > now()
    )
    SELECT
      EXISTS (SELECT 1 FROM live_session) AS session_active,
      EXISTS (SELECT 1 FROM live_client) AS client_active,
      (SELECT id FROM existing_consent LIMIT 1) AS existing_consent_id,
      (SELECT requires_review FROM existing_consent LIMIT 1) AS existing_requires_review,
      (SELECT recent FROM gate) AS recent,
      (SELECT passkey FROM gate) AS passkey
  `);
  if (rows[0]?.session_active !== true) return { outcome: 'no_session' };
  if (rows[0]?.client_active !== true) return { outcome: 'unknown_client' };
  const existingConsentId =
    typeof rows[0]?.existing_consent_id === 'string' ? rows[0].existing_consent_id : null;
  const existingRequiresReview = rows[0]?.existing_requires_review === true;
  if (!requiresReview && !existingRequiresReview && existingConsentId !== null) {
    return {
      outcome: 'granted',
      consentId: existingConsentId,
      ...(selectedSso && { selectedSso }),
    };
  }
  const checks = [
    ...(rows[0]?.recent === true ? ['recent_sign_in'] : []),
    ...(rows[0]?.passkey === true ? ['passkey'] : []),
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

  const consentId = existingConsentId ?? crypto.randomUUID();
  const gatePass =
    existingConsentId !== null
      ? await tx.execute<{ id?: unknown }>(sql`
          WITH pass AS (
            INSERT INTO ${gatePasses} (
              account_id, browser_session_id, tier, action, satisfied_by, expires_at, status, consumed_at
            ) VALUES (
              ${session.accountId}, ${session.id}, 'b', 'third_party_approve',
              ${sql.param(checks)}::uts.gate_check[], now() + ${recentSignInInterval}, 'consumed', now()
            ) RETURNING id
          )
          UPDATE ${thirdPartyConsents}
          SET gate_pass_id = pass.id, requires_review = ${requiresReview}::boolean
          FROM pass
          WHERE ${thirdPartyConsents.id} = ${existingConsentId}::uuid
            AND ${thirdPartyConsents.status} = 'active'
          RETURNING gate_pass_id AS id
        `)
      : await tx.execute<{ id?: unknown }>(sql`
          WITH pass AS (
            INSERT INTO ${gatePasses} (
              account_id, browser_session_id, tier, action, satisfied_by, expires_at, status, consumed_at
            ) VALUES (
              ${session.accountId}, ${session.id}, 'b', 'third_party_approve',
              ${sql.param(checks)}::uts.gate_check[], now() + ${recentSignInInterval}, 'consumed', now()
            ) RETURNING id
          )
          INSERT INTO ${thirdPartyConsents} (
            id, account_id, client_id, org_id, scopes, gate_pass_id, selected_sso_activation,
            service_account_id, resources, requires_review
          )
          SELECT ${consentId}::uuid, ${session.accountId}::text, ${clientId}::text,
            ${orgId}::uuid, ${sql.param(scopes)}::text[], pass.id,
            ${selectedSso?.activation ?? null}::uuid, ${serviceAccountId}::text,
            ${sql.param(resources)}::text[], ${requiresReview}::boolean
          FROM pass
          RETURNING gate_pass_id AS id
        `);
  const passId: unknown = gatePass.rows[0]?.id;
  if (typeof passId !== 'string') throw new Error('consent gate insert returned no ID');
  const clientRef = await auditClientId(clientId);
  await writeAuditEventWithNotice(
    tx,
    {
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
    },
    {
      accountId: session.accountId,
      kind: 'third_party_client_approved',
      details: { clientId: clientRef },
    }
  );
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
