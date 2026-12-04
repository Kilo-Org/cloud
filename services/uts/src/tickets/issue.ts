import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeSessionAudit } from '../bff/session-audit';
import { byteaParameter } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import { accounts, deviceSessions, dpopProofs, orgMemberships, orgSsoPolicies, refreshGrants, tickets } from '../db/schema';
import type { IssueTicketInput, IssueScopeTicketInput, IssueTicketResult, IssueScopeTicketResult } from './store';

const issued = z.object({ expires_at: z.string() });

export function issueGrantTicket(tx: UtsDb, input: IssueTicketInput): Promise<IssueTicketResult> {
  return issue(tx, input, null);
}

export function issueScopedGrantTicket(tx: UtsDb, input: IssueScopeTicketInput): Promise<IssueScopeTicketResult> {
  return issue(tx, input, input);
}

async function issue(tx: UtsDb, input: IssueTicketInput, scoped: IssueScopeTicketInput): Promise<IssueScopeTicketResult>;
async function issue(tx: UtsDb, input: IssueTicketInput, scoped: null): Promise<IssueTicketResult>;
async function issue(tx: UtsDb, input: IssueTicketInput, scoped: IssueScopeTicketInput | null): Promise<IssueScopeTicketResult> {
  if (scoped && (input.clientId !== 'kilo-mobile' || input.audience !== 'cloud-agent-stream' ||
      input.purpose !== 'stream' || scoped.scope !== 'kilo-api:cloud-agent.sessions.read')) {
    return { outcome: 'invalid_target' };
  }
  const [row] = await tx.select({
    grant: refreshGrants, amr: deviceSessions.amr,
    orgAllowed: sql<boolean>`uts.org_requirement_met(${refreshGrants.orgId}, ${orgMemberships.status}, ${orgSsoPolicies.enforcement}, ${deviceSessions.amr})`,
  }).from(refreshGrants)
    .innerJoin(deviceSessions, eq(refreshGrants.deviceSessionId, deviceSessions.id))
    .innerJoin(accounts, eq(refreshGrants.accountId, accounts.id))
    .leftJoin(orgMemberships, and(eq(orgMemberships.orgId, refreshGrants.orgId), eq(orgMemberships.accountId, refreshGrants.accountId)))
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, refreshGrants.orgId))
    .where(and(
      eq(refreshGrants.tokenHash, byteaParameter(input.tokenHash)),
      eq(refreshGrants.id, input.grantId), eq(refreshGrants.clientId, input.clientId),
      eq(refreshGrants.status, 'active'), eq(deviceSessions.status, 'active'), eq(accounts.status, 'active'),
      gt(refreshGrants.expiresAt, sql`now()`), gt(refreshGrants.idleExpiresAt, sql`now()`),
      isNull(refreshGrants.parentGrantId)
    ));
  if (!row) return { outcome: 'invalid_grant' };
  const { grant } = row;
  if (!scoped && (grant.selectedSsoActivation !== null || grant.allowedScopes.includes('kilo-api:cloud-agent.pending-interactions.read'))) {
    return { outcome: 'invalid_grant' };
  }
  if (!grant.dpopJkt.equals(byteaParameter(input.proof.jkt))) {
    const [audited] = await tx.update(refreshGrants).set({ deniedAuditedAt: sql`now()` }).where(and(
      eq(refreshGrants.id, grant.id), or(isNull(refreshGrants.deniedAuditedAt),
        lte(refreshGrants.deniedAuditedAt, sql`now() - interval '1 minute'`))
    )).returning({ id: refreshGrants.id });
    if (audited) await writeSessionAudit(tx, {
      environment: input.environment, type: 'ai.kilo.uts.ticket.denied', activity: 1,
      accountId: grant.accountId, detail: 'dpop key mismatch', attributes: { clientId: grant.clientId, grantId: grant.id },
    });
    return { outcome: 'dpop_mismatch' };
  }
  const [proof] = await tx.insert(dpopProofs).values({
    jkt: grant.dpopJkt, jti: input.proof.jti, expiresAt: sql`now() + interval '121 seconds'`,
  }).onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] }).returning({ jti: dpopProofs.jti });
  if (!proof) return { outcome: 'dpop_replay' };
  let orgId = grant.orgId;
  if (scoped) {
    if (!grant.allowedScopes.includes(scoped.scope)) return { outcome: 'invalid_target' };
    const requestedOrgId = scoped.orgId?.toLowerCase() ?? null;
    if (orgId !== null && requestedOrgId !== null && requestedOrgId !== orgId) return { outcome: 'org_denied' };
    orgId ??= requestedOrgId;
    const [authority] = await tx.select({ allowed: sql<boolean>`
      uts.org_requirement_met(${orgId}::uuid, ${orgMemberships.status}, ${orgSsoPolicies.enforcement}, ${sql.param(row.amr)}::uts.auth_method[]) IS TRUE
      AND uts.role_allows_scopes(ARRAY[${scoped.scope}::text], ${orgMemberships.role})` }).from(accounts)
      .leftJoin(orgMemberships, and(eq(orgMemberships.accountId, accounts.id), sql`${orgMemberships.orgId} = ${orgId}::uuid`))
      .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, orgMemberships.orgId))
      .where(eq(accounts.id, grant.accountId));
    if (!authority?.allowed) return { outcome: 'org_denied' };
  } else {
    if (!row.orgAllowed) return { outcome: 'invalid_grant' };
    if (!grant.allowedScopes.some(scope => scope.startsWith(`${input.audience}:`))) return { outcome: 'invalid_target' };
  }
  const hash = byteaParameter(input.ticketHash);
  const maxLifetime = sql`now() + interval '60 seconds'`;
  const expiry = scoped ? sql`least(${maxLifetime}, ${grant.expiresAt}::timestamptz, ${grant.idleExpiresAt}::timestamptz)` : maxLifetime;
  const result = await tx.execute(sql`INSERT INTO ${tickets}
    (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, org_id, grant_id)
    VALUES (${hash}, ${input.purpose}, ${input.audience}, ${grant.accountId}, ${input.resource},
      ${expiry}, ${grant.clientId}, ${orgId}, ${grant.id}) RETURNING expires_at::text`);
  await writeSessionAudit(tx, {
    environment: input.environment, type: 'ai.kilo.uts.ticket.issued', activity: 1, accountId: grant.accountId,
    attributes: { ticketRef: hash.toString('base64url').slice(0, 8), purpose: input.purpose,
      audience: input.audience, clientId: grant.clientId, grantId: grant.id, org: orgId },
  });
  return { outcome: 'issued', expiresAt: new Date(issued.parse(result.rows[0]).expires_at) };
}
