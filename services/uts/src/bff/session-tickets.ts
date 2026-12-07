import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { tickets } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { browserSessionSatisfiesOrgSso, lockSelectedOrgAuthority } from '../subjects/selected-sso';
import { writeSessionAudit } from './session-audit';
import {
  acceptClientAssertion,
  byteaParameter,
  liveWebSession,
  readSessionAuthority,
} from './session-queries';
import type { IssueTicketInput, IssueTicketResult } from './store';

const IssuedTicketSchema = z.object({ expires_at: z.string() });

export async function issueWebSessionTicket(
  tx: UtsDb,
  input: IssueTicketInput
): Promise<IssueTicketResult> {
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
    return { outcome: 'assertion_replay' };
  const live = await liveWebSession(tx, input.handleHash);
  if (!live) return { outcome: 'invalid_session' };
  if (input.orgId !== null) await lockSelectedOrgAuthority(tx, live.accountId, input.orgId);
  const authority =
    input.orgId === null ? undefined : await readSessionAuthority(tx, live.accountId, input.orgId);
  if (
    (input.orgId !== null &&
      (authority?.membership !== 'active' ||
        !(await browserSessionSatisfiesOrgSso(tx, live.id, live.accountId, input.orgId)))) ||
    !roleAllowsScopes([input.scope], authority?.role ?? null)
  )
    return { outcome: 'org_denied' };
  const hash = byteaParameter(input.ticketHash);
  const result = await tx.execute(sql`INSERT INTO ${tickets}
    (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, org_id, web_session_id)
    VALUES (${hash}, ${input.purpose}, ${input.audience}, ${live.accountId}, ${input.resource},
      least(now() + interval '60 seconds', ${live.idleExpiresAt}::timestamptz, ${live.expiresAt}::timestamptz),
      'kilo-web', ${input.orgId}, ${live.id}) RETURNING expires_at::text`);
  await writeSessionAudit(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.ticket.issued',
    activity: 1,
    accountId: live.accountId,
    attributes: {
      grantType: 'browser_session',
      ticketRef: hash.toString('base64url').slice(0, 8),
      purpose: input.purpose,
      audience: input.audience,
      clientId: 'kilo-web',
      sessionId: live.id,
      org: input.orgId,
    },
  });
  return {
    outcome: 'issued',
    expiresAt: new Date(IssuedTicketSchema.parse(result.rows[0]).expires_at),
  };
}
