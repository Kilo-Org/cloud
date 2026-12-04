import {
  WorkspaceParentBindingSchema,
  type SidebarGrantRequestSchema,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import {
  WorktreeGrantDestinationSchema,
  type WorktreeGrantRequestSchema,
} from '@kilocode/worker-utils/worktree-runtime-grant';
import { and, eq, isNull, lt, notExists, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import type { IdentityStore, UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  orgMemberships,
  orgSsoPolicies,
  revocations,
  runtimeDelegationRevokedKeys,
  ssoConnections,
  workspaceSidebarGrants as sidebar,
  worktreeRuntimeGrants as worktrees,
  worktreeRuntimeGrantRevocations as retired,
} from '../db/schema';

type WorktreeRequest = z.output<typeof WorktreeGrantRequestSchema>;
type Destination = z.output<typeof WorktreeGrantDestinationSchema>;
type SidebarRequest = z.output<typeof SidebarGrantRequestSchema>;
type Admission = { id: string; issuedAt: Date; kid: string };

async function lockSubject(tx: UtsDb, accountId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${accountId}, 0))`
  );
}

async function browserDeadline(
  tx: UtsDb,
  ownerId: string,
  orgId: string | null,
  id: string,
  issuedAt: string | Date,
  kid: string
) {
  const issued = sql`${issuedAt instanceof Date ? issuedAt.toISOString() : issuedAt}::timestamptz`;
  const session = browserSessions;
  const org = sql`${orgId}::uuid`;
  const [source] = await tx
    .select({ deadline: session.expiresAt })
    .from(session)
    .innerJoin(accounts, eq(accounts.id, session.accountId))
    .leftJoin(
      orgMemberships,
      and(eq(orgMemberships.accountId, session.accountId), eq(orgMemberships.orgId, org))
    )
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, orgMemberships.orgId))
    .where(
      and(
        eq(session.id, id),
        eq(session.accountId, ownerId),
        eq(accounts.status, 'active'),
        eq(session.status, 'active'),
        sql`${session.expiresAt} > now() and ${session.idleExpiresAt} > now()`,
        sql`${issued} >= date_trunc('second', ${session.handleIssuedAt})`,
        or(isNull(accounts.revokedBefore), sql`${accounts.revokedBefore} < ${issued}`),
        notExists(
          tx
            .select({ id: revocations.subjectId })
            .from(revocations)
            .where(
              and(
                eq(revocations.kind, 'subject'),
                eq(revocations.subjectId, ownerId),
                sql`${revocations.revokedBefore} >= ${issued}`
              )
            )
        ),
        notExists(
          tx
            .select({ kid: runtimeDelegationRevokedKeys.kid })
            .from(runtimeDelegationRevokedKeys)
            .where(eq(runtimeDelegationRevokedKeys.kid, kid))
        ),
        orgId === null
          ? undefined
          : and(
              eq(orgMemberships.status, 'active'),
              sql`(${orgSsoPolicies.enforcement} is distinct from 'required' or 'sso' = any(${session.handleAmr}))`
            ),
        sql`(${orgSsoPolicies.enforcement} is distinct from 'required' or exists (
        select 1 from ${ssoConnections} where ${ssoConnections.orgId} = ${org}
          and ${ssoConnections.status} = 'active'
          and ${ssoConnections.workosConnectionId} = ${session.ssoConnectionId}
          and ${ssoConnections.workosOrganizationId} = ${session.ssoOrganizationId}
      ))`
      )
    );
  return source?.deadline;
}

export function worktreeGrant(
  store: IdentityStore,
  environment: string,
  input: WorktreeRequest,
  destination: Destination,
  source: Admission | null
) {
  return store.transaction(async tx => {
    const { action, binding } = input;
    const { grantId, ownerId, organizationId } = destination;
    const key = eq(worktrees.id, grantId);
    const match = sql`${worktrees.binding} = ${JSON.stringify(binding)}::jsonb`;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || ${grantId}::uuid::text, 0))`
    );
    if (action === 'revoke') {
      const [mismatch] = await tx
        .select({ id: worktrees.id })
        .from(worktrees)
        .where(and(key, sql`not (${match})`));
      if (mismatch === undefined) {
        await tx.insert(retired).values({ id: grantId, binding }).onConflictDoNothing();
      }
      return null;
    }
    const [revoked] = await tx
      .select({ id: retired.id })
      .from(retired)
      .where(eq(retired.id, grantId));
    if (revoked !== undefined) return null;
    await lockSubject(tx, ownerId);
    if (action === 'issue') {
      if (source === null) return null;
      const deadline = await browserDeadline(
        tx,
        ownerId,
        organizationId,
        source.id,
        source.issuedAt,
        source.kid
      );
      if (deadline === undefined) return null;
      const {
        rows: [timing],
      } = await tx.execute<{ qualifies: boolean }>(
        sql`select ${deadline}::timestamptz >= date_trunc('second', now()) + interval '1 second' as qualifies`
      );
      if (!timing?.qualifies) return null;
      await tx
        .insert(worktrees)
        .values({
          id: grantId,
          accountId: ownerId,
          orgId: organizationId,
          browserSessionId: source.id,
          subjectIssuedAt: source.issuedAt.toISOString(),
          subjectKid: source.kid,
          destination,
          binding,
          issuedAt: sql`date_trunc('second', now())`,
          deadline: sql`least(date_trunc('second', ${deadline}::timestamptz), date_trunc('second', now()) + interval '24 hours')`,
        })
        .onConflictDoNothing();
    }
    const [stored] = await tx
      .select({
        browser_session_id: worktrees.browserSessionId,
        accountId: worktrees.accountId,
        orgId: worktrees.orgId,
        subjectIssuedAt: worktrees.subjectIssuedAt,
        subjectKid: worktrees.subjectKid,
        destination: worktrees.destination,
        live: sql<boolean>`${worktrees.deadline} > clock_timestamp()`,
        issued_at: sql<number>`extract(epoch from ${worktrees.issuedAt})::double precision`,
        deadline: sql<number>`extract(epoch from ${worktrees.deadline})::double precision`,
      })
      .from(worktrees)
      .where(and(key, match))
      .for('update');
    if (
      stored === undefined ||
      !stored.live ||
      (action === 'issue' && stored.browser_session_id !== source?.id) ||
      (await browserDeadline(
        tx,
        stored.accountId,
        stored.orgId,
        stored.browser_session_id,
        stored.subjectIssuedAt,
        stored.subjectKid
      )) === undefined
    )
      return null;
    const storedDestination = WorktreeGrantDestinationSchema.parse(stored.destination);
    await writeAuditEvent(tx, {
      environment,
      type: 'ai.kilo.uts.token.issued',
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      accountId: stored.accountId,
      attributes: {
        grantType: 'worktree_runtime',
        grantId: storedDestination.grantId,
        org: stored.orgId,
        destination: storedDestination.destinationSessionId,
        workload: 'cloud-agent-next',
        action,
      },
    });
    return {
      destination: storedDestination,
      browser_session_id: stored.browser_session_id,
      issued_at: stored.issued_at,
      deadline: stored.deadline,
    };
  });
}

export function sidebarGrant(
  store: IdentityStore,
  environment: string,
  input: SidebarRequest,
  source: Admission | undefined
) {
  return store.transaction(async tx => {
    const { action, parent } = input;
    const { grantId, ownerId, organizationId } = parent;
    const matches = and(
      eq(sidebar.id, grantId),
      sql`${sidebar.parentBinding} = ${JSON.stringify(parent)}::jsonb`
    );
    await lockSubject(tx, ownerId);
    if (action === 'register') {
      if (source === undefined) return null;
      const deadline = await browserDeadline(
        tx,
        ownerId,
        organizationId,
        source.id,
        source.issuedAt,
        source.kid
      );
      if (deadline === undefined) return null;
      const cutoff = sql`to_timestamp(${parent.deadline}::double precision)`;
      const {
        rows: [timing],
      } = await tx.execute<{ qualifies: boolean }>(
        sql`select (${cutoff} > clock_timestamp() and ${cutoff} <= now() + interval '24 hours') as qualifies`
      );
      if (!timing?.qualifies) return null;
      const admission = {
        browserSessionId: source.id,
        subjectIssuedAt: source.issuedAt.toISOString(),
        subjectKid: source.kid,
        expiresAt: sql`least(${cutoff}, date_trunc('second', ${deadline}::timestamptz))`,
      };
      await tx
        .insert(sidebar)
        .values({
          id: grantId,
          authorizationId: parent.authorizationId,
          accountId: ownerId,
          orgId: organizationId,
          parentBinding: parent,
          ...admission,
        })
        .onConflictDoNothing();
      await tx
        .update(sidebar)
        .set(admission)
        .where(
          and(
            matches,
            isNull(sidebar.endedAt),
            lt(sidebar.subjectIssuedAt, admission.subjectIssuedAt)
          )
        );
    }
    const [stored] = await tx
      .select({
        browserSessionId: sidebar.browserSessionId,
        accountId: sidebar.accountId,
        orgId: sidebar.orgId,
        subjectIssuedAt: sidebar.subjectIssuedAt,
        subjectKid: sidebar.subjectKid,
        endedAt: sidebar.endedAt,
        parent: sidebar.parentBinding,
        live: sql<boolean>`${sidebar.expiresAt} > clock_timestamp()`,
        deadline: sql<number>`extract(epoch from ${sidebar.expiresAt})::double precision`,
      })
      .from(sidebar)
      .where(matches)
      .for('update');
    if (stored === undefined) return null;
    if (action === 'revoke') {
      await tx
        .update(sidebar)
        .set({ endedAt: sql`now()` })
        .where(and(matches, isNull(sidebar.endedAt)));
      return null;
    }
    if (
      stored.endedAt !== null ||
      !stored.live ||
      (action === 'register' && stored.browserSessionId !== source?.id) ||
      (await browserDeadline(
        tx,
        stored.accountId,
        stored.orgId,
        stored.browserSessionId,
        stored.subjectIssuedAt,
        stored.subjectKid
      )) === undefined
    )
      return null;
    const storedParent = WorkspaceParentBindingSchema.parse(stored.parent);
    if (action === 'register' || action === 'derive') {
      await writeAuditEvent(tx, {
        environment,
        type: 'ai.kilo.uts.token.issued',
        classUid: 6003,
        activityId: 1,
        outcome: 'success',
        accountId: stored.accountId,
        attributes: {
          grantType: 'workspace_sidebar',
          grantId: storedParent.grantId,
          org: stored.orgId,
          workspace: storedParent.workspaceSessionId,
          workload: 'cloud-agent-next',
          action,
        },
      });
    }
    return { deadline: stored.deadline, parent: storedParent };
  });
}
