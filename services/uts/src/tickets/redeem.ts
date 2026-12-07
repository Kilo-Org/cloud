import type { UtsTicketPurpose } from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { writeSessionAudit } from '../bff/session-audit';
import { subjectNotRevoked } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  deviceSessions,
  orgMemberships,
  refreshGrants,
  tickets,
} from '../db/schema';
import {
  lockSelectedOrgAuthority,
  browserSessionSatisfiesOrgSso,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import type { RedeemTicketResult } from './store';

type Ticket = typeof tickets.$inferSelect;

async function sourceIsLive(tx: UtsDb, ticket: Ticket) {
  const membershipMatch = and(
    sql`${orgMemberships.orgId} = ${ticket.orgId}::uuid`,
    eq(orgMemberships.accountId, ticket.accountId)
  );
  if (ticket.grantId !== null) {
    const [live] = await tx
      .select({
        connection: refreshGrants.selectedSsoConnection,
        organization: refreshGrants.selectedSsoOrganization,
        activation: refreshGrants.selectedSsoActivation,
      })
      .from(refreshGrants)
      .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
      .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
      .where(
        and(
          eq(refreshGrants.id, ticket.grantId),
          eq(refreshGrants.status, 'active'),
          gt(refreshGrants.expiresAt, sql`now()`),
          gt(refreshGrants.idleExpiresAt, sql`now()`),
          eq(deviceSessions.status, 'active'),
          eq(accounts.status, 'active')
        )
      );
    return (
      live !== undefined &&
      (ticket.orgId === null ||
        (await selectedOrgAuthorityIsCurrent(tx, ticket.accountId, ticket.orgId, live)))
    );
  }
  if (ticket.orgId !== null) await lockSelectedOrgAuthority(tx, ticket.accountId, ticket.orgId);
  const [live] = await tx
    .select({
      membership: orgMemberships.status,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .leftJoin(orgMemberships, membershipMatch)
    .where(
      and(
        sql`${browserSessions.id} = ${ticket.webSessionId}::uuid`,
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`),
        isNotNull(browserSessions.handleHash),
        eq(accounts.status, 'active'),
        subjectNotRevoked(tx, browserSessions.accountId, browserSessions.handleIssuedAt)
      )
    );
  if (live === undefined) return false;
  if (ticket.orgId === null) return true;
  return (
    live.membership === 'active' &&
    ticket.webSessionId !== null &&
    (await browserSessionSatisfiesOrgSso(tx, ticket.webSessionId, ticket.accountId, ticket.orgId))
  );
}

export async function redeemTicket(
  tx: UtsDb,
  environment: string,
  hash: Buffer,
  audience: string,
  purpose: UtsTicketPurpose,
  resource: string | null
): Promise<RedeemTicketResult> {
  const match = eq(tickets.ticketHash, hash);
  const [locked] = await tx
    .select({ ticket: tickets, unexpired: sql<boolean>`${tickets.expiresAt} > now()` })
    .from(tickets)
    .where(match)
    .for('update');
  if (!locked) return { outcome: 'unknown' };
  const { ticket, unexpired } = locked;
  const grantId = ticket.grantId ?? ticket.webSessionId;

  async function audit(kind: 'denied' | 'reused' | 'redeemed', detail: string | null) {
    await writeSessionAudit(tx, {
      environment,
      type: `ai.kilo.uts.ticket.${kind}`,
      activity: 2,
      accountId: ticket.accountId,
      ...(detail === null ? {} : { detail }),
      attributes: {
        ticketRef: hash.toString('base64url').slice(0, 8),
        purpose: ticket.purpose,
        audience: ticket.audience,
        grantId,
      },
    });
  }
  if (ticket.status === 'consumed') {
    const [updated] = await tx
      .update(tickets)
      .set({ deniedAuditedAt: sql`now()` })
      .where(
        and(
          match,
          or(isNull(tickets.deniedAuditedAt), lt(tickets.deniedAuditedAt, tickets.consumedAt))
        )
      )
      .returning({ status: tickets.status });
    if (updated) await audit('reused', 'ticket used before');
    return { outcome: 'unknown' };
  }
  if (!unexpired) return { outcome: 'unknown' };
  const mismatch =
    ticket.audience !== audience
      ? 'audience mismatch'
      : ticket.purpose !== purpose
        ? 'purpose mismatch'
        : ticket.resource !== resource
          ? 'resource mismatch'
          : null;
  if (mismatch !== null) {
    const [updated] = await tx
      .update(tickets)
      .set({ deniedAuditedAt: sql`now()` })
      .where(
        and(
          match,
          or(
            isNull(tickets.deniedAuditedAt),
            lte(tickets.deniedAuditedAt, sql`now() - interval '1 minute'`)
          )
        )
      )
      .returning({ status: tickets.status });
    if (updated) await audit('denied', mismatch);
    return { outcome: 'unknown' };
  }
  if (!(await sourceIsLive(tx, ticket))) return { outcome: 'unknown' };
  if (grantId === null || ticket.clientId === null) throw new Error('incomplete ticket binding');
  await tx
    .update(tickets)
    .set({ status: 'consumed', consumedAt: sql`now()` })
    .where(match);
  await audit('redeemed', null);
  return {
    outcome: 'redeemed',
    accountId: ticket.accountId,
    purpose,
    resource: ticket.resource,
    orgId: ticket.orgId,
    grantId,
    clientId: ticket.clientId,
  };
}
