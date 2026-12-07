import {
  PreviewSessionBindingSchema,
  PreviewSessionClaimsSchema,
  PreviewSessionOwnerSchema,
  previewTicketResource,
  type PreviewSessionIssueSchema,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { writeSessionAudit } from '../bff/session-audit';
import { subjectNotRevoked } from '../bff/session-queries';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions, orgMemberships, previewSessions, tickets } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { browserSessionSatisfiesOrgSso, lockSelectedOrgAuthority } from '../subjects/selected-sso';
import { redeemTicket } from '../tickets/redeem';

const parentDeadline = sql`least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`;
const membershipMatch = and(
  eq(orgMemberships.orgId, tickets.orgId),
  eq(orgMemberships.accountId, tickets.accountId)
);
const parentMatches = and(
  eq(browserSessions.id, tickets.webSessionId),
  eq(browserSessions.accountId, tickets.accountId)
);
const parentAuthority = {
  organizationId: tickets.orgId,
  accountId: tickets.accountId,
  sessionId: browserSessions.id,
  membership: orgMemberships.status,
  role: orgMemberships.role,
};
function allowedParent(db: UtsDb) {
  return and(
    eq(browserSessions.status, 'active'),
    isNotNull(browserSessions.handleHash),
    eq(accounts.status, 'active'),
    subjectNotRevoked(db, browserSessions.accountId, browserSessions.handleIssuedAt)
  );
}
async function canPreview(
  tx: UtsDb,
  row: {
    organizationId: string | null;
    accountId: string;
    sessionId: string;
    membership: typeof orgMemberships.$inferSelect.status | null;
    role: typeof orgMemberships.$inferSelect.role | null;
  }
) {
  return (
    roleAllowsScopes(['cloud-agent-next:sessions.preview'], row.role) &&
    (row.organizationId === null ||
      (row.membership === 'active' &&
        (await browserSessionSatisfiesOrgSso(
          tx,
          row.sessionId,
          row.accountId,
          row.organizationId
        ))))
  );
}
const entry = and(
  eq(tickets.status, 'issued'),
  eq(tickets.purpose, 'preview'),
  eq(tickets.audience, 'cloud-agent-preview'),
  eq(tickets.clientId, 'kilo-web')
);

export async function inspectPreviewEntry(db: UtsDb, hash: Buffer, resource: string) {
  const [bound] = await db
    .select({ accountId: tickets.accountId, orgId: tickets.orgId })
    .from(tickets)
    .where(eq(tickets.ticketHash, hash));
  if (!bound) return null;
  if (bound.orgId !== null) await lockSelectedOrgAuthority(db, bound.accountId, bound.orgId);
  const [owner] = await db
    .select({ ...parentAuthority })
    .from(tickets)
    .innerJoin(browserSessions, parentMatches)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .leftJoin(orgMemberships, membershipMatch)
    .where(
      and(
        eq(tickets.ticketHash, hash),
        eq(tickets.resource, resource),
        entry,
        allowedParent(db),
        gt(tickets.expiresAt, sql`statement_timestamp()`),
        sql`${parentDeadline} > statement_timestamp()`
      )
    );
  return owner && (await canPreview(db, owner))
    ? PreviewSessionOwnerSchema.parse({
        userId: owner.accountId,
        organizationId: owner.organizationId ?? undefined,
      })
    : null;
}

export async function issuePreviewSession(
  tx: UtsDb,
  environment: string,
  ticketHash: Buffer,
  credentialHash: Buffer,
  binding: z.infer<typeof PreviewSessionIssueSchema>['binding']
) {
  const resource = previewTicketResource(binding);
  const match = and(eq(tickets.ticketHash, ticketHash), eq(tickets.resource, resource), entry);
  const [locked] = await tx
    .select({
      requestTime: sql<string>`statement_timestamp()::text`,
      accountId: tickets.accountId,
      orgId: tickets.orgId,
    })
    .from(tickets)
    .where(and(match, gt(tickets.expiresAt, sql`statement_timestamp()`)))
    .for('update');
  if (!locked) return null;
  if (locked.orgId !== null) await lockSelectedOrgAuthority(tx, locked.accountId, locked.orgId);
  const deadline = sql`date_trunc('second', least(${parentDeadline}, ${locked.requestTime}::timestamptz + interval '1 hour'))`;
  const [parent] = await tx
    .select({
      ...parentAuthority,
      deadline: sql<string>`${deadline}::text`,
      expiry: sql<number>`extract(epoch FROM ${deadline})::integer`,
    })
    .from(tickets)
    .innerJoin(browserSessions, parentMatches)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .leftJoin(orgMemberships, membershipMatch)
    .where(
      and(
        eq(tickets.ticketHash, ticketHash),
        allowedParent(tx),
        sql`${deadline} > ${locked.requestTime}::timestamptz`
      )
    );
  if (!parent || !(await canPreview(tx, parent))) return null;
  const redeemed = await redeemTicket(
    tx,
    environment,
    ticketHash,
    'cloud-agent-preview',
    'preview',
    resource
  );
  if (redeemed.outcome !== 'redeemed') return null;
  await tx
    .insert(previewSessions)
    .values({ ticketHash, credentialHash, binding, expiresAt: parent.deadline });
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.preview_session.issued',
    activity: 1,
    accountId: redeemed.accountId,
    system: true,
    attributes: {
      ticketRef: ticketHash.toString('base64url').slice(0, 8),
      sessionId: redeemed.grantId,
      org: redeemed.orgId,
      workload: 'cloud-agent-next',
    },
  });
  return parent.expiry;
}

export async function verifyPreviewSession(db: UtsDb, hash: Buffer, host: string) {
  const [bound] = await db
    .select({ accountId: tickets.accountId, orgId: tickets.orgId })
    .from(previewSessions)
    .innerJoin(tickets, eq(tickets.ticketHash, previewSessions.ticketHash))
    .where(eq(previewSessions.credentialHash, hash));
  if (!bound) return null;
  if (bound.orgId !== null) await lockSelectedOrgAuthority(db, bound.accountId, bound.orgId);
  const [row] = await db
    .select({
      binding: previewSessions.binding,
      expiresAt: sql<number>`extract(epoch FROM ${previewSessions.expiresAt})::integer`,
      ...parentAuthority,
    })
    .from(previewSessions)
    .innerJoin(tickets, eq(tickets.ticketHash, previewSessions.ticketHash))
    .innerJoin(browserSessions, parentMatches)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .leftJoin(orgMemberships, membershipMatch)
    .where(
      and(
        eq(previewSessions.credentialHash, hash),
        sql`${previewSessions.binding} ->> 'host' = ${host}`,
        gt(previewSessions.expiresAt, sql`statement_timestamp()`),
        sql`${parentDeadline} > statement_timestamp()`,
        allowedParent(db)
      )
    );
  return row && (await canPreview(db, row))
    ? PreviewSessionClaimsSchema.parse({
        ...PreviewSessionBindingSchema.parse(row.binding),
        expiresAt: row.expiresAt,
        userId: row.accountId,
        organizationId: row.organizationId ?? undefined,
      })
    : null;
}
