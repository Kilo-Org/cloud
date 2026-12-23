import type { UtsTicketPurpose } from '@kilocode/uts-contracts';
import { and, eq, getTableColumns, gt, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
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
import { tryLockSubjectShared } from '../subjects/authority-locks';
import {
  authorityAnswerVersion,
  authorityFenceSql,
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  orgAuthorityUnavailable,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import { liveRefreshGrant, ticketEligibility } from './predicates';
import type { RedeemTicketResult } from './store';

type Ticket = typeof tickets.$inferSelect;

function tableColumns<T extends PgTable>(table: T) {
  const { name, schema } = getTableConfig(table);
  const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
  const tableName = schema === undefined ? quote(name) : `${quote(schema)}.${quote(name)}`;
  const columns = getTableColumns(table);
  return {
    table: tableName,
    col: (column: keyof typeof columns) => `${tableName}.${quote(columns[column].name)}`,
  };
}

// The live-source lookups project and filter the same columns for every redemption, while the
// ticket's primary-key predicate and its FOR SHARE lock stay inside each CTE. Putting the id
// predicate inside the locking CTE makes PostgreSQL lock at most the one backing row and, under
// READ COMMITTED, wait for a concurrent revocation and re-evaluate liveness on the new row version.
// Because now() stays fixed at transaction start across that wait, the outer join re-checks the
// locked row's exact deadline with clock_timestamp().
const refreshGr = tableColumns(refreshGrants);
const devices = tableColumns(deviceSessions);
const accts = tableColumns(accounts);
const browsers = tableColumns(browserSessions);
const revokes = tableColumns(revocations);

function refreshGrantLiveSql(grantId: string) {
  return sql`
    SELECT
      ${sql.raw(refreshGr.col('id'))} AS id,
      ${sql.raw(refreshGr.col('selectedSsoConnection'))} AS connection,
      ${sql.raw(refreshGr.col('selectedSsoOrganization'))} AS organization,
      ${sql.raw(refreshGr.col('selectedSsoActivation'))} AS activation,
      floor(extract(epoch FROM least(${sql.raw(refreshGr.col('expiresAt'))}, ${sql.raw(refreshGr.col('idleExpiresAt'))})))::double precision AS expires_at,
      least(${sql.raw(refreshGr.col('expiresAt'))}, ${sql.raw(refreshGr.col('idleExpiresAt'))}) AS deadline
    FROM ${sql.raw(refreshGr.table)}
    INNER JOIN ${sql.raw(devices.table)} ON ${sql.raw(devices.col('id'))} = ${sql.raw(refreshGr.col('deviceSessionId'))}
    INNER JOIN ${sql.raw(accts.table)} ON ${sql.raw(accts.col('id'))} = ${sql.raw(refreshGr.col('accountId'))}
    WHERE ${liveRefreshGrant}
      AND ${sql.raw(refreshGr.col('id'))} = ${grantId}
    FOR SHARE OF "refresh_grants"
  `;
}

function browserSessionLiveSql(webSessionId: string | null) {
  return sql`
    SELECT
      ${sql.raw(browsers.col('id'))} AS id,
      ${sql.raw(browsers.col('ssoConnectionId'))} AS sso_connection_id,
      ${sql.raw(browsers.col('ssoOrganizationId'))} AS sso_organization_id,
      floor(extract(epoch FROM least(${sql.raw(browsers.col('expiresAt'))}, ${sql.raw(browsers.col('idleExpiresAt'))})))::double precision AS expires_at,
      least(${sql.raw(browsers.col('expiresAt'))}, ${sql.raw(browsers.col('idleExpiresAt'))}) AS deadline
    FROM ${sql.raw(browsers.table)}
    INNER JOIN ${sql.raw(accts.table)} ON ${sql.raw(accts.col('id'))} = ${sql.raw(browsers.col('accountId'))}
    WHERE ${sql.raw(browsers.col('status'))} = 'active'
      AND ${sql.raw(browsers.col('idleExpiresAt'))} > now()
      AND ${sql.raw(browsers.col('expiresAt'))} > now()
      AND ${sql.raw(browsers.col('handleHash'))} IS NOT NULL
      AND ${sql.raw(accts.col('status'))} = 'active'
      AND (${sql.raw(accts.col('revokedBefore'))} IS NULL OR ${sql.raw(accts.col('revokedBefore'))} < ${sql.raw(browsers.col('handleIssuedAt'))})
      AND NOT EXISTS (
        SELECT 1 FROM ${sql.raw(revokes.table)}
        WHERE ${sql.raw(revokes.col('kind'))} = 'subject'
          AND ${sql.raw(revokes.col('subjectId'))} = ${sql.raw(browsers.col('accountId'))}
          AND ${sql.raw(revokes.col('revokedBefore'))} >= ${sql.raw(browsers.col('handleIssuedAt'))}
      )
      AND ${sql.raw(browsers.col('id'))} = ${webSessionId}::uuid
    FOR SHARE OF "browser_sessions"
  `;
}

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
  if (!(await tryLockSubjectShared(tx, ticket.accountId))) orgAuthorityUnavailable();
  const fence = authorityFenceSql(ticket.accountId, authorityAnswerVersion(authority));
  if (ticket.grantId !== null) {
    const { rows } = await tx.execute<{
      fenced: boolean;
      connection: string | null;
      organization: string | null;
      activation: string | null;
      expires_at: number | null;
    }>(sql`
      WITH live AS MATERIALIZED (
        ${refreshGrantLiveSql(ticket.grantId)}
      )
      SELECT
        (${fence}) AS fenced,
        live.connection AS connection,
        live.organization AS organization,
        live.activation AS activation,
        live.expires_at AS expires_at
      FROM (SELECT 1) AS anchor
      LEFT JOIN live ON live.deadline > clock_timestamp()
    `);
    const live = rows[0];
    if (live?.fenced === true) orgAuthorityUnavailable();
    if (live === undefined || live.expires_at === null) return null;
    return selectedOrgAuthorityIsCurrent(authority, live) &&
      originalConnectionLive(sessionSso, {
        connection: live.connection,
        organization: live.organization,
      })
      ? live.expires_at
      : null;
  }
  const { rows } = await tx.execute<{
    fenced: boolean;
    sso_connection_id: string | null;
    sso_organization_id: string | null;
    expires_at: number | null;
  }>(sql`
    WITH live AS MATERIALIZED (
      ${browserSessionLiveSql(ticket.webSessionId)}
    )
    SELECT
      (${fence}) AS fenced,
      live.sso_connection_id AS sso_connection_id,
      live.sso_organization_id AS sso_organization_id,
      live.expires_at AS expires_at
    FROM (SELECT 1) AS anchor
    LEFT JOIN live ON live.deadline > clock_timestamp()
  `);
  const live = rows[0];
  if (live?.fenced === true) orgAuthorityUnavailable();
  if (live === undefined || live.expires_at === null) return null;
  return browserSessionSatisfiesOrgSso(authority, {
    ssoConnectionId: live.sso_connection_id,
    ssoOrganizationId: live.sso_organization_id,
  }) &&
    originalConnectionLive(sessionSso, {
      connection: live.sso_connection_id,
      organization: live.sso_organization_id,
    })
    ? live.expires_at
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
  const eligibility = ticketEligibility({ ...ticket, unexpired }, { audience, purpose, resource });
  if (eligibility.outcome === 'consumed') {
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
  if (eligibility.outcome === 'expired') return { outcome: 'unknown' };
  if (eligibility.outcome === 'mismatch') {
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
    if (updated) await audit('denied', eligibility.detail);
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
