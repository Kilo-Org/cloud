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
import { accounts, browserSessions, previewSessions, tickets } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSsoById,
  lockSelectedOrgAuthority,
  orgAuthorityIsMember,
  orgAuthorityRole,
} from '../subjects/selected-sso';
import { redeemTicket } from '../tickets/redeem';

const parentDeadline = sql`least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`;
const parentMatches = and(
  eq(browserSessions.id, tickets.webSessionId),
  eq(browserSessions.accountId, tickets.accountId)
);
const parentAuthority = {
  organizationId: tickets.orgId,
  accountId: tickets.accountId,
  sessionId: browserSessions.id,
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
  row: { organizationId: string | null; accountId: string; sessionId: string },
  authority: OrgAuthorityAnswer | null
) {
  authorityForBoundRow(row.organizationId, authority);
  return (
    roleAllowsScopes(['cloud-agent-next:sessions.preview'], orgAuthorityRole(authority)) &&
    (row.organizationId === null ||
      (orgAuthorityIsMember(authority) &&
        (await browserSessionSatisfiesOrgSsoById(tx, authority, row.sessionId, row.accountId))))
  );
}
const entry = and(
  eq(tickets.status, 'issued'),
  eq(tickets.purpose, 'preview'),
  eq(tickets.audience, 'cloud-agent-preview'),
  eq(tickets.clientId, 'kilo-web')
);

export async function inspectPreviewEntry(
  db: UtsDb,
  hash: Buffer,
  resource: string,
  authority: OrgAuthorityAnswer | null
) {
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
  return owner && (await canPreview(db, owner, authority))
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
  binding: z.infer<typeof PreviewSessionIssueSchema>['binding'],
  authority: OrgAuthorityAnswer | null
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
    .where(
      and(
        eq(tickets.ticketHash, ticketHash),
        allowedParent(tx),
        sql`${deadline} > ${locked.requestTime}::timestamptz`
      )
    );
  if (!parent || !(await canPreview(tx, parent, authority))) return null;
  const redeemed = await redeemTicket(
    tx,
    environment,
    ticketHash,
    'cloud-agent-preview',
    'preview',
    resource,
    authority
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

export async function verifyPreviewSession(
  db: UtsDb,
  hash: Buffer,
  host: string,
  authority: OrgAuthorityAnswer | null,
  binding: { accountId: string; orgId: string | null } | null
) {
  if (binding === null) return null;
  if (binding.orgId !== null) await lockSelectedOrgAuthority(db, binding.accountId, binding.orgId);
  const [row] = await db
    .select({
      binding: previewSessions.binding,
      expiresAt: sql<number>`extract(epoch FROM ${previewSessions.expiresAt})::integer`,
      parentIssuedAt: sql<
        number | null
      >`floor(extract(epoch FROM ${browserSessions.handleIssuedAt}))::double precision`,
      ...parentAuthority,
    })
    .from(previewSessions)
    .innerJoin(tickets, eq(tickets.ticketHash, previewSessions.ticketHash))
    .innerJoin(browserSessions, parentMatches)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(
      and(
        eq(previewSessions.credentialHash, hash),
        sql`${previewSessions.binding} ->> 'host' = ${host}`,
        gt(previewSessions.expiresAt, sql`statement_timestamp()`),
        sql`${parentDeadline} > statement_timestamp()`,
        allowedParent(db)
      )
    );
  if (
    !row ||
    row.accountId !== binding.accountId ||
    row.organizationId !== binding.orgId ||
    !(await canPreview(db, row, authority))
  ) {
    return null;
  }
  return {
    ...PreviewSessionClaimsSchema.parse({
      ...PreviewSessionBindingSchema.parse(row.binding),
      expiresAt: row.expiresAt,
      userId: row.accountId,
      organizationId: row.organizationId ?? undefined,
    }),
    parentSid: row.sessionId,
    parentIssuedAt: row.parentIssuedAt,
  };
}
