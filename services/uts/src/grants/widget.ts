import {
  KILO_API_AUDIENCE,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_HOME_WIDGET_GRANTS_PER_HOUR,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent, writeAuditEvents, type AuditWrite } from '../audit/write';
import type { UtsDb } from '../db/client';
import { KILO_MOBILE_CLIENT_CLASS, refreshGrants, revocations } from '../db/schema';
import { StoredFeedEntryRowSchema, type FeedEntry } from '../revocation/entries';
import { feedEntryProjection } from '../revocation/store';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { lockAccount } from '../subjects/authority-locks';
import {
  assertAuthorityFence,
  authorityForBoundRow,
  orgAuthorityRole,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import { base64url } from '../token/credentials';
import { claimDeniedAudit } from '../token/denied-audit';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { grantFeedCutoff, grantFeedExpiry } from './limits';
import {
  noPersonalGrantSso,
  personalGrantSsoDecision,
  type PersonalGrantSso,
} from './personal-sso';
import { consumeProof, readFirstPartyRefresh, roleAllowsScopes } from './refresh-queries';
import type { HomeWidgetExchangeInput, HomeWidgetExchangeResult } from './store';

export async function exchangeWidget(
  tx: UtsDb,
  input: HomeWidgetExchangeInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<HomeWidgetExchangeResult> {
  const [located] = await tx
    .select({
      accountId: refreshGrants.accountId,
      orgId: refreshGrants.orgId,
      scopes: refreshGrants.allowedScopes,
    })
    .from(refreshGrants)
    .where(sql`${refreshGrants.tokenHash} = ${input.parentTokenHash}`);
  if (
    !located ||
    (located.orgId !== null &&
      located.scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE))
  )
    return { outcome: 'invalid_grant' };
  await lockAccount(tx, located.accountId, 'key share');
  // Fence whenever an organization answer is consumed: the parent grant's org, or — for a
  // personal parent — the requested org the cross-org widget grant is bound to.
  if ((located.orgId ?? input.orgId) !== null)
    await assertAuthorityFence(tx, located.accountId, authority);
  const parent = await readFirstPartyRefresh(tx, input.parentTokenHash, 'update');
  if (
    !parent ||
    !parent.grantLive ||
    parent.id !== input.parentGrantId ||
    parent.clientId !== input.clientId ||
    parent.clientId !== KILO_MOBILE_CLIENT_ID ||
    parent.clientClass !== KILO_MOBILE_CLIENT_CLASS ||
    parent.parentId !== null
  ) {
    return { outcome: 'invalid_grant' };
  }
  if (!parent.jkt.equals(input.proof.jkt)) {
    if (await claimDeniedAudit(tx, 'first_party', parent.id)) {
      await writeAuditEvent(tx, {
        environment: input.environment,
        type: 'ai.kilo.uts.token.denied',
        classUid: 6003,
        activityId: 1,
        outcome: 'denied',
        outcomeDetail: 'dpop key mismatch',
        accountId: parent.accountId,
        attributes: {
          grantType: 'token_exchange',
          clientId: await auditClientId(parent.clientId),
          grantId: parent.id,
        },
      });
    }
    return { outcome: 'dpop_mismatch' };
  }
  // The organization check runs only after the grant proved live and the proof's key matched it:
  // a leaked or revoked refresh token without its key must never learn an org's membership or SSO.
  // PostgreSQL uuid values round-trip in lowercase, so compare and emit canonical lowercase ids.
  const requestedOrg = input.orgId?.toLowerCase() ?? null;
  const parentOrg = parent.orgId?.toLowerCase() ?? null;
  const targetOrg = parentOrg ?? requestedOrg;
  authorityForBoundRow(targetOrg, authority);
  if (
    targetOrg !== null &&
    !selectedOrgAuthorityIsCurrent(authority, {
      connection: parent.selectedSsoConnection,
      organization: parent.selectedSsoOrganization,
    })
  )
    return { outcome: parentOrg === null ? 'org_denied' : 'invalid_grant' };
  // A prepared hold that began on an active account masks it as blocked while the removal is in
  // flight. The hold clears on its own, so the exchange answers a retryable 503 instead of the
  // terminal refusal that would make the app latch a widget-grant refusal. A hold that began
  // blocked, or a blocked account without a prepared hold, stays terminal.
  if (parent.accountHeld) return { outcome: 'temporarily_unavailable' };
  if (!parent.accountActive) return { outcome: 'invalid_grant' };
  // A personal parent has no organization authority of its own to re-check, so its stored SSO
  // proof is checked here instead (src/grants/personal-sso.ts). The full decision (original
  // connection AND primary-email domain) runs on EVERY use, including a widget exchange that
  // names an organization: an open requested organization must not receive an org-bound widget
  // grant past a domain-SSO mandate the parent does not prove. A dead original connection is
  // terminal; a domain-SSO refusal naming an organization answers `org_denied` (the same
  // non-terminal refusal an SSO-required requested organization gets above). Same rule as the
  // first-party silent-org refresh (which maps it to `interaction_required`).
  if (parentOrg === null) {
    const proof = {
      connection: parent.selectedSsoConnection,
      organization: parent.selectedSsoOrganization,
    };
    const decision = personalGrantSsoDecision(personal, proof, {
      flow: 'home_widget',
      clientKind: 'first_party',
      grantId: parent.id,
    });
    if (!decision.ok) {
      if (decision.reason === 'domain_sso' && requestedOrg !== null)
        return { outcome: 'org_denied' };
      return { outcome: 'invalid_grant' };
    }
  } else if (
    !originalConnectionLive(sessionSso, {
      connection: parent.selectedSsoConnection,
      organization: parent.selectedSsoOrganization,
    })
  ) {
    // An organization-bound parent keeps its original WorkOS connection check even where the
    // organization does not require SSO: disabling that connection revokes the widget exchange.
    return { outcome: 'invalid_grant' };
  }
  if (!(await consumeProof(tx, input.proof))) return { outcome: 'dpop_replay' };
  const { scope } = input;
  if (scope !== KILO_API_HOME_WIDGET_SCOPE || !parent.scopes.includes(scope))
    return { outcome: 'invalid_scope' };

  const [quota] = await tx
    .select({
      count: sql<number>`count(*)::integer`,
      retryAfterSeconds: sql<number>`greatest(1, ceil(extract(epoch FROM min(${refreshGrants.createdAt}) + interval '1 hour' - now()))::integer)`,
    })
    .from(refreshGrants)
    .where(
      and(
        eq(refreshGrants.parentGrantId, parent.id),
        sql`${refreshGrants.createdAt} > now() - interval '1 hour'`
      )
    );
  if (quota.count >= UTS_HOME_WIDGET_GRANTS_PER_HOUR)
    return { outcome: 'rate_limited', retryAfterSeconds: quota.retryAfterSeconds };

  const orgId = parentOrg ?? requestedOrg;
  if (parentOrg !== null && requestedOrg !== null && requestedOrg !== parentOrg)
    return { outcome: 'org_denied' };
  const role = orgAuthorityRole(authority);
  const scopes = [scope];
  if (!roleAllowsScopes(scopes, role)) return { outcome: 'invalid_scope' };

  const { rows: replacedRows } = await tx.execute<{ id: string; feed_eligible: boolean }>(sql`
    UPDATE ${refreshGrants}
    SET status = 'revoked', revoked_at = now(), revoke_reason = 'replaced'
    WHERE parent_grant_id = ${parent.id} AND status = 'active'
    RETURNING id, idle_expires_at > ${grantFeedCutoff} AS feed_eligible
  `);
  const replaced = replacedRows[0];
  const clientId = await auditClientId(parent.clientId);
  const { rows } = await tx.execute(sql`INSERT INTO ${refreshGrants} (
    id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
    allowed_scopes, org_id, idle_expires_at, expires_at, parent_grant_id, audit_environment,
    selected_sso_connection, selected_sso_organization, selected_sso_activation
  ) VALUES (${input.widgetGrantId}, ${parent.accountId}, ${parent.deviceSessionId}, ${parent.clientId}, ${KILO_MOBILE_CLIENT_CLASS},
    ${input.widgetTokenHash}, ${parent.jkt}, ${sql.param(scopes)}::text[], ${orgId}, ${parent.idleExpiresAt},
    ${parent.idleExpiresAt}, ${parent.id}, ${input.environment},
    ${parent.selectedSsoConnection}, ${parent.selectedSsoOrganization},
    ${parent.selectedSsoActivation}) RETURNING widget_revision::text AS revision`);
  const revision: unknown = rows[0]?.revision;
  if (typeof revision !== 'string') throw new Error('widget insert returned no revision');
  const tokenIds = [crypto.randomUUID()];
  const audits: AuditWrite[] = [];
  if (replaced) {
    audits.push({
      environment: input.environment,
      type: 'ai.kilo.uts.grant.revoked',
      classUid: 3002,
      activityId: 2,
      outcome: 'success',
      accountId: parent.accountId,
      attributes: {
        clientId,
        clientKind: 'first_party',
        grantId: replaced.id,
        parentGrantId: parent.id,
        reason: 'replaced',
      },
    });
  }
  audits.push({
    environment: input.environment,
    type: 'ai.kilo.uts.grant.created',
    classUid: 3002,
    activityId: 1,
    outcome: 'success',
    accountId: parent.accountId,
    attributes: {
      grantType: 'token_exchange',
      clientId,
      clientKind: 'first_party',
      grantId: input.widgetGrantId,
      parentGrantId: parent.id,
      parentRefreshRef: base64url(input.parentTokenHash.subarray(0, 6)),
      refreshRef: base64url(input.widgetTokenHash.subarray(0, 6)),
      tokenRefs: tokenIds,
      scopes,
      audiences: [KILO_API_AUDIENCE],
      tokenLifetimeSeconds: [String(accessTokenLifetimeSeconds(scope))],
      org: orgId,
    },
  });
  await writeAuditEvents(tx, audits);
  let feedEntries: FeedEntry[] = [];
  if (replaced?.feed_eligible) {
    const { rows: feedRows } = await tx.execute<Record<string, unknown>>(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      VALUES ('grant', ${replaced.id}, ${grantFeedExpiry})
      ON CONFLICT (kind, subject_id) DO NOTHING
      RETURNING ${feedEntryProjection('revocations')}
    `);
    feedEntries = feedRows.map(row => StoredFeedEntryRowSchema.parse(row));
  }
  const deadline = new Date(parent.idleExpiresAt);
  return {
    outcome: 'issued',
    subjectId: parent.accountId,
    orgId,
    // Emit the parent session's real SSO organization even for a cross-organization widget,
    // so the token carries true provenance instead of an `amr`-only admission.
    ssoOrganizationId: parent.ssoOrganizationId,
    orgRole: role,
    authTime: new Date(parent.authTime),
    amr: parent.amr,
    tokenIds,
    scopes,
    refreshExpiresAt: deadline,
    grantRevision: Number(revision),
    grantExpiresAt: deadline,
    feedEntries,
  };
}
