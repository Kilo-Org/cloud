import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { accounts, orgMemberships, orgSsoPolicies, tickets } from '../db/schema';
import { writeSessionAudit } from './session-audit';
import { acceptClientAssertion, byteaParameter, liveWebSession } from './session-queries';
import type { IssueTicketInput, IssueTicketResult } from './store';

const IssuedTicketSchema = z.object({ expires_at: z.string() });

export async function issueWebSessionTicket(tx: UtsDb, input: IssueTicketInput): Promise<IssueTicketResult> {
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt))) return { outcome: 'assertion_replay' };
  const live = await liveWebSession(tx, input.handleHash);
  if (!live) return { outcome: 'invalid_session' };
  const [authority] = await tx.select({ allowed: sql<boolean>`(uts.org_requirement_met(${input.orgId}::uuid,
    ${orgMemberships.status}, ${orgSsoPolicies.enforcement}, ${sql.param(live.handleAmr)}::uts.auth_method[]) IS TRUE
    AND uts.role_allows_scopes(ARRAY[${input.scope}::text], ${orgMemberships.role}) IS NOT FALSE)` })
    .from(accounts)
    .leftJoin(orgMemberships, and(eq(orgMemberships.accountId, accounts.id), sql`${orgMemberships.orgId} = ${input.orgId}::uuid`))
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, orgMemberships.orgId))
    .where(eq(accounts.id, live.accountId));
  if (!authority?.allowed) return { outcome: 'org_denied' };
  const hash = byteaParameter(input.ticketHash);
  const result = await tx.execute(sql`INSERT INTO ${tickets}
    (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, org_id, web_session_id)
    VALUES (${hash}, ${input.purpose}, ${input.audience}, ${live.accountId}, ${input.resource},
      least(now() + interval '60 seconds', ${live.idleExpiresAt}::timestamptz, ${live.expiresAt}::timestamptz),
      'kilo-web', ${input.orgId}, ${live.id}) RETURNING expires_at::text`);
  await writeSessionAudit(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.ticket.issued', activity: 1, accountId: live.accountId,
    attributes: {
      grantType: 'browser_session', ticketRef: hash.toString('base64url').slice(0, 8),
      purpose: input.purpose, audience: input.audience, clientId: 'kilo-web', sessionId: live.id, org: input.orgId,
    },
  });
  return { outcome: 'issued', expiresAt: new Date(IssuedTicketSchema.parse(result.rows[0]).expires_at) };
}
