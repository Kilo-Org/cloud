import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { browserSessions, tickets } from '../db/schema';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import { roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  lockSelectedOrgAuthority,
  orgAuthorityRole,
} from '../subjects/selected-sso';
import { ticketLifetimeInterval } from '../tickets/issue';
import { writeSessionAudit } from './session-audit';
import {
  browserHandleEndedSql,
  byteaParameter,
  readWebSessionWithAssertion,
} from './session-queries';
import type { IssueTicketInput, IssueTicketResult } from './store';

const IssuedTicketSchema = z.object({ expires_at: z.string() });

export async function issueWebSessionTicket(
  tx: UtsDb,
  input: IssueTicketInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<IssueTicketResult> {
  // One snapshot classifies the session and spends the assertion in the same statement: an
  // ended, expired or revoked session is terminal, and a live session whose active account a
  // prepared hold masks is a retryable 503 whose proof is not spent, so the retry's proof
  // still works and tickets resume after the abort. Order is preserved exactly: the held
  // mask answers before the replay check, and a replay answers before an invalid session.
  const { state, proofAccepted, connectionLive } = await readWebSessionWithAssertion(
    tx,
    input.handleHash,
    input.assertion,
    sessionSso
  );
  const read =
    state === undefined || !state.sessionLive
      ? { outcome: 'invalid_session' as const }
      : state.accountActive
        ? { outcome: 'active' as const, session: state.session }
        : state.accountHeld
          ? { outcome: 'temporarily_unavailable' as const }
          : { outcome: 'invalid_session' as const };
  if (read.outcome === 'temporarily_unavailable') {
    return { outcome: 'temporarily_unavailable' };
  }
  if (!proofAccepted) return { outcome: 'assertion_replay' };
  if (read.outcome === 'invalid_session' || !connectionLive) return { outcome: 'invalid_session' };
  const live = read.session;
  if (input.orgId !== null) {
    authorityForBoundRow(input.orgId, authority);
    await lockSelectedOrgAuthority(tx, live.accountId, authority);
  } else {
    // Personal ticket: the snapshot above is unlocked, so take the subject-wide prepared-hold
    // fence (shared subject lock and uts.authority_holds probe) before minting, as grants do.
    await lockSelectedOrgAuthority(tx, live.accountId);
  }
  if (input.orgId === null) {
    const effectivePersonal =
      personal === noPersonalGrantSso && sessionSso !== undefined
        ? { ...personal, sessionSso }
        : personal;
    if (
      !personalGrantSsoAllows(
        effectivePersonal,
        {
          connection: live.ssoConnectionId,
          organization: live.ssoOrganizationId,
        },
        {
          flow: 'web_session_ticket',
          clientKind: 'first_party',
          grantId: live.id,
        }
      )
    ) {
      return { outcome: 'invalid_session' };
    }
  }
  if (
    !browserSessionSatisfiesOrgSso(authority, live) ||
    !roleAllowsScopes([input.scope], orgAuthorityRole(authority))
  )
    return { outcome: 'org_denied' };
  // The snapshot above ran before the subject lock and holds no row lock. Lock the session under
  // the exact handle presented and re-read its liveness: a revocation or a handle rotation that
  // committed since then ends the ticket, and a later one waits for this transaction.
  const [current] = await tx
    .select({ ended: browserHandleEndedSql(live.id, input.handleHash) })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, live.id),
        eq(browserSessions.accountId, live.accountId),
        eq(browserSessions.handleHash, byteaParameter(input.handleHash)),
        eq(browserSessions.status, 'active')
      )
    )
    .for('share');
  if (current === undefined || current.ended) return { outcome: 'invalid_session' };
  const hash = byteaParameter(input.ticketHash);
  const result = await tx.execute(sql`INSERT INTO ${tickets}
    (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, org_id, web_session_id)
    VALUES (${hash}, ${input.purpose}, ${input.audience}, ${live.accountId}, ${input.resource},
      least(now() + ${ticketLifetimeInterval}, ${live.idleExpiresAt}::timestamptz, ${live.expiresAt}::timestamptz),
      ${KILO_WEB_CLIENT_ID}, ${input.orgId}, ${live.id}) RETURNING expires_at::text`);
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
      clientId: KILO_WEB_CLIENT_ID,
      sessionId: live.id,
      org: input.orgId,
    },
  });
  return {
    outcome: 'issued',
    expiresAt: new Date(IssuedTicketSchema.parse(result.rows[0]).expires_at),
  };
}
