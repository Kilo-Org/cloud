import type { UtsTicketPurpose } from '@kilocode/uts-contracts';
import { and, eq, gt, gte, isNotNull, isNull, lt, lte, notExists, or, sql } from 'drizzle-orm';
import { writeSessionAudit } from '../bff/session-audit';
import type { UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  deviceSessions,
  refreshGrants,
  revocations,
  tickets,
} from '../db/schema';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  lockSelectedOrgAuthority,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import type { RedeemTicketResult } from './store';

type Ticket = typeof tickets.$inferSelect;

async function liveSourceExpiry(
  tx: UtsDb,
  ticket: Ticket,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
) {
  // The ticket names its organization: a pre-read that found none proves nothing, and a prepared
  // subject hold fences the redemption of a grant ticket as it does a browser-session one. The
  // hold fence applies to personal tickets too: lock order stays subject before grant/session
  // rows, exactly as the discord stream redemption does.
  if (ticket.orgId !== null) authorityForBoundRow(ticket.orgId, authority);
  await lockSelectedOrgAuthority(tx, ticket.accountId, authority);
  if (ticket.grantId !== null) {
    const [live] = await tx
      .select({
        connection: refreshGrants.selectedSsoConnection,
        organization: refreshGrants.selectedSsoOrganization,
        activation: refreshGrants.selectedSsoActivation,
        expiresAt: sql<number>`floor(extract(epoch FROM least(${refreshGrants.expiresAt}, ${refreshGrants.idleExpiresAt})))::double precision`,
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
    return live &&
      selectedOrgAuthorityIsCurrent(authority, live) &&
      originalConnectionLive(sessionSso, {
        connection: live.connection,
        organization: live.organization,
      })
      ? live.expiresAt
      : null;
  }
  const [live] = await tx
    .select({
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
      expiresAt: sql<number>`floor(extract(epoch FROM least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})))::double precision`,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(
      and(
        sql`${browserSessions.id} = ${ticket.webSessionId}::uuid`,
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`),
        isNotNull(browserSessions.handleHash),
        eq(accounts.status, 'active'),
        // The accounts row is already joined above, so its fence reads directly off it; the
        // subject revocations table keeps its fence.
        or(
          isNull(accounts.revokedBefore),
          lt(accounts.revokedBefore, browserSessions.handleIssuedAt)
        ),
        notExists(
          tx
            .select({ id: revocations.id })
            .from(revocations)
            .where(
              and(
                eq(revocations.kind, 'subject'),
                eq(revocations.subjectId, browserSessions.accountId),
                gte(revocations.revokedBefore, browserSessions.handleIssuedAt)
              )
            )
        )
      )
    );
  return live &&
    browserSessionSatisfiesOrgSso(authority, live) &&
    originalConnectionLive(sessionSso, {
      connection: live.ssoConnectionId,
      organization: live.ssoOrganizationId,
    })
    ? live.expiresAt
    : null;
}

export async function redeemTicket(
  tx: UtsDb,
  environment: string,
  hash: Buffer,
  audience: string,
  purpose: UtsTicketPurpose,
  resource: string | null,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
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
  const sourceExpiresAt = await liveSourceExpiry(tx, ticket, authority, sessionSso);
  if (sourceExpiresAt === null) return { outcome: 'unknown' };
  if (grantId === null || ticket.clientId === null) throw new Error('incomplete ticket binding');
  // `unexpired` read transaction-start `now()` before the row-lock wait, so re-check expiry at
  // consume time with `clock_timestamp()`: a ticket that expired while waiting never redeems.
  const [consumed] = await tx
    .update(tickets)
    .set({ status: 'consumed', consumedAt: sql`now()` })
    .where(and(match, eq(tickets.status, 'issued'), gt(tickets.expiresAt, sql`clock_timestamp()`)))
    .returning({ status: tickets.status });
  if (consumed === undefined) return { outcome: 'unknown' };
  await audit('redeemed', null);
  return {
    outcome: 'redeemed',
    accountId: ticket.accountId,
    purpose,
    resource: ticket.resource,
    orgId: ticket.orgId,
    grantId,
    clientId: ticket.clientId,
    sourceExpiresAt,
  };
}
