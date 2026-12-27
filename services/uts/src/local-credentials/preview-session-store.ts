import {
  CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE,
  PreviewSessionBindingSchema,
  PreviewSessionClaimsSchema,
  PreviewSessionOwnerSchema,
  UTS_PREVIEW_TICKET_AUDIENCE,
  previewTicketResource,
  utsScopeEntry,
  type PreviewSessionIssueSchema,
} from '@kilocode/uts-contracts';
import { and, eq, gt, gte, isNotNull, isNull, lt, notExists, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { writeSessionAudit } from '../bff/session-audit';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions, previewSessions, revocations, tickets } from '../db/schema';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import { roleAllowsScope } from '../scopes/policy';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  lockSelectedOrgAuthority,
  orgAuthorityIsMember,
  orgAuthorityRole,
  originalConnectionLive,
} from '../subjects/selected-sso';

const parentDeadline = sql`least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`;
const parentMatches = and(
  eq(browserSessions.id, tickets.webSessionId),
  eq(browserSessions.accountId, tickets.accountId)
);
const parentAuthority = {
  organizationId: tickets.orgId,
  accountId: tickets.accountId,
  sessionId: browserSessions.id,
  ssoConnectionId: browserSessions.ssoConnectionId,
  ssoOrganizationId: browserSessions.ssoOrganizationId,
};
function allowedParent(db: UtsDb) {
  return and(
    eq(browserSessions.status, 'active'),
    isNotNull(browserSessions.handleHash),
    eq(accounts.status, 'active'),
    or(isNull(accounts.revokedBefore), lt(accounts.revokedBefore, browserSessions.handleIssuedAt)),
    notExists(
      db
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
  );
}
function canPreview(
  row: {
    organizationId: string | null;
    accountId: string;
    sessionId?: string | null;
    ssoConnectionId?: string | null;
    ssoOrganizationId?: string | null;
  },
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
) {
  authorityForBoundRow(row.organizationId, authority);
  const previewScope = utsScopeEntry(CLOUD_AGENT_NEXT_SESSIONS_PREVIEW_SCOPE);
  if (previewScope === null || !roleAllowsScope(previewScope, orgAuthorityRole(authority))) {
    return false;
  }
  const proof = {
    connection: row.ssoConnectionId ?? null,
    organization: row.ssoOrganizationId ?? null,
  };
  if (row.organizationId === null) {
    const effectivePersonal =
      personal === noPersonalGrantSso && sessionSso !== undefined
        ? { ...personal, sessionSso }
        : personal;
    return personalGrantSsoAllows(effectivePersonal, proof, {
      flow: 'preview_session',
      clientKind: 'first_party',
      ...(row.sessionId == null ? {} : { grantId: row.sessionId }),
    });
  }
  return (
    originalConnectionLive(sessionSso, proof) &&
    orgAuthorityIsMember(authority) &&
    browserSessionSatisfiesOrgSso(authority, {
      ssoConnectionId: proof.connection,
      ssoOrganizationId: proof.organization,
    })
  );
}
const entry = and(
  eq(tickets.status, 'issued'),
  eq(tickets.purpose, 'preview'),
  eq(tickets.audience, UTS_PREVIEW_TICKET_AUDIENCE),
  eq(tickets.clientId, 'kilo-web')
);

export async function inspectPreviewEntry(
  db: UtsDb,
  hash: Buffer,
  resource: string,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso,
  prefetched?: { accountId: string; orgId: string | null }
) {
  // Only immutable ticket identifiers are read before the selected-organization fence. Mutable
  // session/account/revocation state must be read afterwards, under a fresh snapshot, so a
  // concurrent hold or revocation cannot land between the read and the authority lock.
  let bound = prefetched;
  if (bound === undefined) {
    [bound] = await db
      .select({ accountId: tickets.accountId, orgId: tickets.orgId })
      .from(tickets)
      .where(eq(tickets.ticketHash, hash));
  }
  if (!bound) return null;
  if (bound.orgId !== null) await lockSelectedOrgAuthority(db, bound.accountId, authority);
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
  return owner &&
    owner.accountId === bound.accountId &&
    (owner.organizationId ?? null) === bound.orgId &&
    canPreview(owner, authority, sessionSso, personal)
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
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
) {
  const resource = previewTicketResource(binding);
  const match = and(eq(tickets.ticketHash, ticketHash), eq(tickets.resource, resource), entry);
  const [locked] = await tx
    .select({
      requestTime: sql<string>`statement_timestamp()::text`,
      accountId: tickets.accountId,
      orgId: tickets.orgId,
      webSessionId: tickets.webSessionId,
    })
    .from(tickets)
    .where(and(match, gt(tickets.expiresAt, sql`statement_timestamp()`)))
    .for('update');
  if (!locked) return null;
  await lockSelectedOrgAuthority(tx, locked.accountId, authority);
  const deadline = sql`date_trunc('second', least(${parentDeadline}, ${locked.requestTime}::timestamptz + interval '1 hour'))`;
  const [parentRow] = await tx
    .select({
      sessionId: browserSessions.id,
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
      deadline: sql<string>`${deadline}::text`,
      expiry: sql<number>`extract(epoch FROM ${deadline})::integer`,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(
      and(
        eq(browserSessions.id, sql`${locked.webSessionId}::uuid`),
        eq(browserSessions.accountId, locked.accountId),
        allowedParent(tx),
        sql`${deadline} > ${locked.requestTime}::timestamptz`
      )
    );
  const parent = parentRow && {
    ...parentRow,
    organizationId: locked.orgId,
    accountId: locked.accountId,
  };
  if (!parent || !canPreview(parent, authority, sessionSso, personal)) return null;
  const [consumed] = await tx
    .update(tickets)
    .set({ status: 'consumed', consumedAt: sql`now()` })
    .where(and(match, eq(tickets.status, 'issued'), gt(tickets.expiresAt, sql`clock_timestamp()`)))
    .returning({ status: tickets.status });
  if (consumed === undefined) return null;
  const ticketRef = ticketHash.toString('base64url').slice(0, 8);
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.ticket.redeemed',
    activity: 2,
    accountId: locked.accountId,
    attributes: {
      ticketRef,
      purpose: 'preview',
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      grantId: parent.sessionId,
    },
  });
  await tx
    .insert(previewSessions)
    .values({ ticketHash, credentialHash, binding, expiresAt: parent.deadline });
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.preview_session.issued',
    activity: 1,
    accountId: locked.accountId,
    system: true,
    attributes: {
      ticketRef,
      sessionId: parent.sessionId,
      org: locked.orgId,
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
  binding: { accountId: string; orgId: string | null } | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
) {
  if (binding === null) return null;
  if (binding.orgId !== null) await lockSelectedOrgAuthority(db, binding.accountId, authority);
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
    !canPreview(row, authority, sessionSso, personal)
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
