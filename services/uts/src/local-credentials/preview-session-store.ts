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
import {
  accounts,
  browserSessions,
  orgMemberships,
  orgSsoPolicies,
  previewSessions,
  tickets,
} from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { orgRequirementMet } from '../subjects/selected-sso';
import { redeemTicket } from '../tickets/redeem';

const parentDeadline = sql`least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`;
const membershipMatch = and(
  eq(orgMemberships.orgId, tickets.orgId),
  eq(orgMemberships.accountId, tickets.accountId)
);
const policyMatch = eq(orgSsoPolicies.orgId, tickets.orgId);
const parentMatches = and(
  eq(browserSessions.id, tickets.webSessionId),
  eq(browserSessions.accountId, tickets.accountId)
);
const parentAuthority = {
  organizationId: tickets.orgId,
  membership: orgMemberships.status,
  enforcement: orgSsoPolicies.enforcement,
  role: orgMemberships.role,
  amr: browserSessions.handleAmr,
};
function allowedParent(db: UtsDb) {
  return and(
    eq(browserSessions.status, 'active'),
    isNotNull(browserSessions.handleHash),
    eq(accounts.status, 'active'),
    subjectNotRevoked(db, browserSessions.accountId, browserSessions.handleIssuedAt)
  );
}
function canPreview(row: {
  organizationId: string | null;
  membership: typeof orgMemberships.$inferSelect.status | null;
  enforcement: typeof orgSsoPolicies.$inferSelect.enforcement | null;
  role: typeof orgMemberships.$inferSelect.role | null;
  amr: string[] | null;
}) {
  return (
    orgRequirementMet(row.organizationId, row.membership, row.enforcement, row.amr) &&
    roleAllowsScopes(['cloud-agent-next:sessions.preview'], row.role)
  );
}
const entry = and(
  eq(tickets.status, 'issued'),
  eq(tickets.purpose, 'preview'),
  eq(tickets.audience, 'cloud-agent-preview'),
  eq(tickets.clientId, 'kilo-web')
);

export async function inspectPreviewEntry(db: UtsDb, hash: Buffer, resource: string) {
  const [owner] = await db
    .select({ userId: tickets.accountId, ...parentAuthority })
    .from(tickets)
    .innerJoin(browserSessions, parentMatches)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .leftJoin(orgMemberships, membershipMatch)
    .leftJoin(orgSsoPolicies, policyMatch)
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
  return owner && canPreview(owner)
    ? PreviewSessionOwnerSchema.parse({
        userId: owner.userId,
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
    .select({ requestTime: sql<string>`statement_timestamp()::text` })
    .from(tickets)
    .where(and(match, gt(tickets.expiresAt, sql`statement_timestamp()`)))
    .for('update');
  if (!locked) return null;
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
    .leftJoin(orgSsoPolicies, policyMatch)
    .where(
      and(
        eq(tickets.ticketHash, ticketHash),
        allowedParent(tx),
        sql`${deadline} > ${locked.requestTime}::timestamptz`
      )
    );
  if (!parent || !canPreview(parent)) return null;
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
  const [row] = await db
    .select({
      binding: previewSessions.binding,
      expiresAt: sql<number>`extract(epoch FROM ${previewSessions.expiresAt})::integer`,
      userId: tickets.accountId,
      ...parentAuthority,
    })
    .from(previewSessions)
    .innerJoin(tickets, eq(tickets.ticketHash, previewSessions.ticketHash))
    .innerJoin(browserSessions, parentMatches)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .leftJoin(orgMemberships, membershipMatch)
    .leftJoin(orgSsoPolicies, policyMatch)
    .where(
      and(
        eq(previewSessions.credentialHash, hash),
        sql`${previewSessions.binding} ->> 'host' = ${host}`,
        gt(previewSessions.expiresAt, sql`statement_timestamp()`),
        sql`${parentDeadline} > statement_timestamp()`,
        allowedParent(db)
      )
    );
  return row && canPreview(row)
    ? PreviewSessionClaimsSchema.parse({
        ...PreviewSessionBindingSchema.parse(row.binding),
        expiresAt: row.expiresAt,
        userId: row.userId,
        organizationId: row.organizationId ?? undefined,
      })
    : null;
}
