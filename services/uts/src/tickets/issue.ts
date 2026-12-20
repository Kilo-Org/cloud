import { UTS_TICKET_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeSessionAudit } from '../bff/session-audit';
import { byteaParameter } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import { accounts, deviceSessions, refreshGrants, tickets } from '../db/schema';
import { personalGrantSsoDecision, type PersonalGrantSso } from '../grants/personal-sso';
import { consumeProof, roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  effectiveSessionSso,
  lockSelectedOrgAuthority,
  orgAuthorityRole,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';
import type {
  IssueTicketInput,
  IssueScopeTicketInput,
  IssueTicketResult,
  IssueScopeTicketResult,
} from './store';

const issued = z.object({ expires_at: z.string() });

/** The one ticket lifetime in SQL. */
export const ticketLifetimeInterval = sql`make_interval(secs => ${UTS_TICKET_LIFETIME_SECONDS})`;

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
  if (
    scoped &&
    (input.clientId !== 'kilo-mobile' ||
      input.audience !== 'cloud-agent-stream' ||
      input.purpose !== 'stream' ||
      scoped.scope !== 'kilo-api:cloud-agent.sessions.read')
  ) {
    return { outcome: 'invalid_target' };
  }
  const [row] = await tx
    .select({
      grant: refreshGrants,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(refreshGrants.deviceSessionId, deviceSessions.id))
    .innerJoin(accounts, eq(refreshGrants.accountId, accounts.id))
    .where(
      and(
        eq(refreshGrants.tokenHash, byteaParameter(input.tokenHash)),
        eq(refreshGrants.id, input.grantId),
        eq(refreshGrants.clientId, input.clientId),
        eq(refreshGrants.status, 'active'),
        eq(deviceSessions.status, 'active'),
        eq(accounts.status, 'active'),
        gt(refreshGrants.expiresAt, sql`now()`),
        gt(refreshGrants.idleExpiresAt, sql`now()`),
        isNull(refreshGrants.parentGrantId)
      )
    );
  if (!row) return { outcome: 'invalid_grant' };
  const { grant } = row;
  const proof = {
    connection: grant.selectedSsoConnection,
    organization: grant.selectedSsoOrganization,
    activation: grant.selectedSsoActivation,
  };
  if (
    !scoped &&
    (grant.allowedScopes.includes('kilo-api:cloud-agent.pending-interactions.read') ||
      (grant.orgId !== null && selectedOrgSsoRequirement(authority) === 'required'))
  ) {
    return { outcome: 'invalid_grant' };
  }
  if (!grant.dpopJkt.equals(byteaParameter(input.proof.jkt))) {
    const [audited] = await tx
      .update(refreshGrants)
      .set({ deniedAuditedAt: sql`now()` })
      .where(
        and(
          eq(refreshGrants.id, grant.id),
          or(
            isNull(refreshGrants.deniedAuditedAt),
            lte(refreshGrants.deniedAuditedAt, sql`now() - interval '1 minute'`)
          )
        )
      )
      .returning({ id: refreshGrants.id });
    if (audited)
      await writeSessionAudit(tx, {
        environment: input.environment,
        type: 'ai.kilo.uts.ticket.denied',
        activity: 1,
        accountId: grant.accountId,
        detail: 'dpop key mismatch',
        attributes: { clientId: grant.clientId, grantId: grant.id },
      });
    return { outcome: 'dpop_mismatch' };
  }
  if (!(await consumeProof(tx, input.proof))) return { outcome: 'dpop_replay' };
  let orgId = grant.orgId;
  if (scoped) {
    if (!grant.allowedScopes.includes(scoped.scope)) return { outcome: 'invalid_target' };
    const requestedOrgId = scoped.orgId?.toLowerCase() ?? null;
    if (orgId !== null && requestedOrgId !== null && requestedOrgId !== orgId)
      return { outcome: 'org_denied' };
    orgId ??= requestedOrgId;
    if (orgId !== null) {
      authorityForBoundRow(orgId, authority);
      await lockSelectedOrgAuthority(tx, grant.accountId, authority);
    } else {
      // Personal scoped ticket: the subject-wide prepared-hold fence still applies.
      await lockSelectedOrgAuthority(tx, grant.accountId);
    }
    if (
      !selectedOrgAuthorityIsCurrent(authority, proof) ||
      !roleAllowsScopes([scoped.scope], orgAuthorityRole(authority)) ||
      (grant.orgId !== null &&
        !originalConnectionLive(effectiveSessionSso(personal.sessionSso, authority), proof))
    )
      return { outcome: 'org_denied' };
  } else {
    if (grant.orgId !== null) {
      authorityForBoundRow(grant.orgId, authority);
      await lockSelectedOrgAuthority(tx, grant.accountId, authority);
      if (!selectedOrgAuthorityIsCurrent(authority, proof)) return { outcome: 'invalid_grant' };
      if (
        grant.orgId !== null &&
        !originalConnectionLive(effectiveSessionSso(personal.sessionSso, authority), proof)
      )
        return { outcome: 'invalid_grant' };
    } else {
      // Personal ticket: the grant/account snapshot above is unlocked, so run the subject-wide
      // prepared-hold fence (shared subject lock) before the insert, as redeem does.
      await lockSelectedOrgAuthority(tx, grant.accountId);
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
