import { UTS_TICKET_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { writeSessionAudit } from '../bff/session-audit';
import { byteaParameter } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  refreshGrants as refreshGrantsTable,
  tickets,
} from '../db/schema';
import { personalGrantSsoDecision, type PersonalGrantSso } from '../grants/personal-sso';
import { consumeProof, roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityAnswerVersion,
  authorityForBoundRow,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  preparedHoldAccountMaskSql,
  selectedOrgAuthorityIsCurrent,
  subjectHoldState,
} from '../subjects/selected-sso';
import { claimDeniedAudit } from '../token/denied-audit';
import { refreshGrantLive, scopedTicketTargetAllowed } from './predicates';
import type {
  IssueTicketInput,
  IssueScopeTicketInput,
  IssueTicketResult,
  IssueScopeTicketResult,
} from './store';

const issued = z.object({ expires_at: z.string() });

/** The one ticket lifetime in SQL. */
export const ticketLifetimeInterval = sql`make_interval(secs => ${UTS_TICKET_LIFETIME_SECONDS})`;

/**
 * PostgreSQL requires an unqualified relation name in a locking clause's `OF` list, while the
 * grant SELECT reads the schema-qualified table. An alias carrying the relation's own name emits
 * that bare identifier for `FOR SHARE OF refresh_grants` without changing the FROM clause.
 */
const refreshGrants = alias(refreshGrantsTable, 'refresh_grants');

export { scopedTicketTargetAllowed };

export function issueGrantTicket(
  tx: UtsDb,
  input: IssueTicketInput,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso
): Promise<IssueTicketResult> {
  return issue(tx, input, null, authority, personal);
}

export function issueScopedGrantTicket(
  tx: UtsDb,
  input: IssueScopeTicketInput,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso
): Promise<IssueScopeTicketResult> {
  return issue(tx, input, input, authority, personal);
}

async function issue(
  tx: UtsDb,
  input: IssueTicketInput,
  scoped: IssueScopeTicketInput,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso
): Promise<IssueScopeTicketResult>;
async function issue(
  tx: UtsDb,
  input: IssueTicketInput,
  scoped: null,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso
): Promise<IssueTicketResult>;
async function issue(
  tx: UtsDb,
  input: IssueTicketInput,
  scoped: IssueScopeTicketInput | null,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso
): Promise<IssueScopeTicketResult> {
  if (scoped && !scopedTicketTargetAllowed(scoped)) {
    return { outcome: 'invalid_target' };
  }
  const [row] = await tx
    .select({
      grant: refreshGrantsTable,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      accountHeld: preparedHoldAccountMaskSql(accounts.status, accounts.id),
    })
    .from(refreshGrantsTable)
    .innerJoin(deviceSessions, eq(refreshGrantsTable.deviceSessionId, deviceSessions.id))
    .innerJoin(accounts, eq(refreshGrantsTable.accountId, accounts.id))
    .where(
      and(
        eq(refreshGrantsTable.tokenHash, byteaParameter(input.tokenHash)),
        eq(refreshGrantsTable.id, input.grantId),
        eq(refreshGrantsTable.clientId, input.clientId),
        refreshGrantLive
      )
    )
    .for('share', { of: refreshGrants });
  if (!row) return { outcome: 'invalid_grant' };
  const { grant } = row;
  const proof = {
    connection: grant.selectedSsoConnection,
    organization: grant.selectedSsoOrganization,
    activation: grant.selectedSsoActivation,
  };
  if (
    !scoped &&
    ((grant.orgId !== null && grant.selectedSsoActivation !== null) ||
      grant.allowedScopes.includes('kilo-api:cloud-agent.pending-interactions.read'))
  ) {
    return { outcome: 'invalid_grant' };
  }
  if (!grant.dpopJkt.equals(byteaParameter(input.proof.jkt))) {
    // Upgrading a shared lock while others hold FOR SHARE can deadlock (40P01). Probe with a
    // non-blocking upgrade first; when another holder contests it, skip the throttle update but
    // still record the denial audit event.
    const [upgrade] = await tx
      .select({ id: refreshGrantsTable.id })
      .from(refreshGrantsTable)
      .where(eq(refreshGrantsTable.id, grant.id))
      .for('no key update', { skipLocked: true });
    if (upgrade === undefined || (await claimDeniedAudit(tx, 'first_party', grant.id))) {
      await writeSessionAudit(tx, {
        environment: input.environment,
        type: 'ai.kilo.uts.ticket.denied',
        activity: 1,
        accountId: grant.accountId,
        detail: 'dpop key mismatch',
        attributes: { clientId: grant.clientId, grantId: grant.id },
      });
    }
    return { outcome: 'dpop_mismatch' };
  }
  const requestedOrgId = scoped?.orgId?.toLowerCase() ?? null;
  const boundOrgId = grant.orgId ?? requestedOrgId;
  // A grant whose account is masked by an active-began prepared hold or an in-flight exclusive
  // subject lock clears on its own: answer retryable without consuming the caller's proof. A
  // revoked, expired, non-root, blocked or held-saved grant stays terminal before this point.
  if (row.accountHeld) return { outcome: 'temporarily_unavailable' };
  const hold = await subjectHoldState(
    tx,
    grant.accountId,
    boundOrgId === null ? undefined : authorityAnswerVersion(authority)
  );
  if (hold === 'temporary') return { outcome: 'temporarily_unavailable' };
  if (hold === 'held' || !row.accountActive) return { outcome: 'invalid_grant' };
  if (hold === 'fenced') orgAuthorityUnavailable();
  if (!(await consumeProof(tx, input.proof))) return { outcome: 'dpop_replay' };
  let orgId = grant.orgId;
  if (scoped) {
    if (!grant.allowedScopes.includes(scoped.scope)) return { outcome: 'invalid_target' };
    if (grant.orgId !== null && requestedOrgId !== null && requestedOrgId !== grant.orgId)
      return { outcome: 'org_denied' };
    orgId ??= requestedOrgId;
    if (orgId !== null) authorityForBoundRow(orgId, authority);
    if (
      !selectedOrgAuthorityIsCurrent(authority, proof) ||
      !roleAllowsScopes([scoped.scope], orgAuthorityRole(authority))
    )
      return { outcome: 'org_denied' };
  } else {
    if (grant.orgId !== null) {
      authorityForBoundRow(grant.orgId, authority);
      if (!selectedOrgAuthorityIsCurrent(authority, proof)) return { outcome: 'invalid_grant' };
    }
    if (!grant.allowedScopes.some(scope => scope.startsWith(`${input.audience}:`)))
      return { outcome: 'invalid_target' };
  }
  if (grant.orgId === null) {
    const decision = personalGrantSsoDecision(personal, proof, {
      flow: 'ticket',
      clientKind: 'first_party',
      grantId: grant.id,
    });
    if (!decision.ok)
      return {
        outcome:
          orgId !== null && decision.reason === 'domain_sso' ? 'org_denied' : 'invalid_grant',
      };
  }
  const hash = byteaParameter(input.ticketHash);
  const maxLifetime = sql`now() + ${ticketLifetimeInterval}`;
  const expiry = scoped
    ? sql`least(${maxLifetime}, ${grant.expiresAt}::timestamptz, ${grant.idleExpiresAt}::timestamptz)`
    : maxLifetime;
  const result = await tx.execute(sql`INSERT INTO ${tickets}
    (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, org_id, grant_id)
    VALUES (${hash}, ${input.purpose}, ${input.audience}, ${grant.accountId}, ${input.resource},
      ${expiry}, ${grant.clientId}, ${orgId}, ${grant.id}) RETURNING expires_at::text`);
  await writeSessionAudit(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.ticket.issued',
    activity: 1,
    accountId: grant.accountId,
    attributes: {
      ticketRef: hash.toString('base64url').slice(0, 8),
      purpose: input.purpose,
      audience: input.audience,
      clientId: grant.clientId,
      grantId: grant.id,
      org: orgId,
    },
  });
  return { outcome: 'issued', expiresAt: new Date(issued.parse(result.rows[0]).expires_at) };
}
