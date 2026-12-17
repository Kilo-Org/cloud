import {
  WorkspaceParentBindingSchema,
  type SidebarGrantRequestSchema,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import {
  WorktreeGrantDestinationSchema,
  type WorktreeGrantRequestSchema,
} from '@kilocode/worker-utils/worktree-runtime-grant';
import { and, eq, isNull, lt, notExists, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import type { IdentityStore, UtsDb } from '../db/client';
import {
  accounts,
  browserSessions,
  revocations,
  runtimeDelegationRevokedKeys,
  workspaceSidebarGrantRevocations as sidebarRetired,
  workspaceSidebarGrants as sidebar,
  worktreeRuntimeGrants as worktrees,
  worktreeRuntimeGrantRevocations as retired,
} from '../db/schema';
import type { FeedEntry } from '../revocation/entries';
import { liveFeedEntries } from '../revocation/store';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { lockSubject, lockSubjectShared } from '../subjects/authority-locks';
import {
  assertAuthorityFence,
  authorityAnswerFenced,
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  originalConnectionLive,
} from '../subjects/selected-sso';

type WorktreeRequest = z.output<typeof WorktreeGrantRequestSchema>;
type Destination = z.output<typeof WorktreeGrantDestinationSchema>;
type SidebarRequest = z.output<typeof SidebarGrantRequestSchema>;
type Admission = { id: string; issuedAt: Date; kid: string };

type WorktreeStoredRow = {
  browser_session_id: string;
  accountId: string;
  orgId: string | null;
  subjectIssuedAt: string;
  subjectKid: string;
  destination: unknown;
  live: boolean;
  issued_at: number;
  deadline: number;
  admissionMatches: boolean;
};

type SidebarStoredRow = {
  browserSessionId: string;
  accountId: string;
  orgId: string | null;
  subjectIssuedAt: string;
  subjectKid: string;
  endedAt: string | null;
  parent: unknown;
  live: boolean;
  deadline: number;
  admissionMatches: boolean;
};

type BrowserDeadlineOptions = {
  /** A retired sidebar grant id, refused before the session's SSO checks run. */
  retiredGrantId?: string;
  /** A proof key distinct from the subject key, refused when revoked. */
  proofKid?: string;
  /** A timing predicate evaluated in the SELECT list so SSO checks still run first. */
  qualifies?: (deadline: typeof browserSessions.expiresAt) => SQL;
};

async function browserDeadline(
  tx: UtsDb,
  ownerId: string,
  orgId: string | null,
  id: string,
  issuedAt: string | Date,
  kid: string,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  options: BrowserDeadlineOptions = {}
) {
  const issued = sql`${issuedAt instanceof Date ? issuedAt.toISOString() : issuedAt}::timestamptz`;
  const session = browserSessions;
  const conditions = [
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
  ];
  if (options.retiredGrantId !== undefined) {
    const retiredId = options.retiredGrantId;
    conditions.push(
      notExists(
        tx
          .select({ id: sidebarRetired.id })
          .from(sidebarRetired)
          .where(eq(sidebarRetired.id, retiredId))
      )
    );
  }
  if (options.proofKid !== undefined && options.proofKid !== kid) {
    const proofKid = options.proofKid;
    conditions.push(
      notExists(
        tx
          .select({ kid: runtimeDelegationRevokedKeys.kid })
          .from(runtimeDelegationRevokedKeys)
          .where(eq(runtimeDelegationRevokedKeys.kid, proofKid))
      )
    );
  }
  const qualifies = options.qualifies?.(session.expiresAt) ?? sql<boolean>`true`;
  const [source] = await tx
    .select({
      deadline: session.expiresAt,
      qualifies,
      ssoConnectionId: session.ssoConnectionId,
      ssoOrganizationId: session.ssoOrganizationId,
    })
    .from(session)
    .innerJoin(accounts, eq(accounts.id, session.accountId))
    .where(and(...conditions));
  if (source === undefined) return undefined;
  if (
    orgId !== null &&
    !browserSessionSatisfiesOrgSso(authorityForBoundRow(orgId, authority), source)
  )
    return undefined;
  // The parent session's original WorkOS connection must still be live, whatever the
  // organization's SSO policy: a disabled or rotated connection ends derived grants from it.
  if (
    !originalConnectionLive(sessionSso, {
      connection: source.ssoConnectionId,
      organization: source.ssoOrganizationId,
    })
  )
    return undefined;
  if (source.qualifies !== true) return undefined;
  return source.deadline;
}

/**
 * Retires a worktree grant for good and answers the live `workflow_grant` feed entry its tombstone
 * wrote (or wrote before, for a retry), which the caller publishes before it answers: a token the
 * grant already issued is refused from then on, not only after the feed's next backfill.
 */
export function revokeWorktreeGrant(
  store: IdentityStore,
  binding: WorktreeRequest['binding']
): Promise<FeedEntry[]> {
  return store.transaction(async tx => {
    const { grantId } = binding;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || ${grantId}::uuid::text, 0))`
    );
    const [mismatch] = await tx
      .select({ id: worktrees.id })
      .from(worktrees)
      .where(
        and(
          eq(worktrees.id, grantId),
          sql`not (${worktrees.binding} = ${JSON.stringify(binding)}::jsonb)`
        )
      );
    if (mismatch !== undefined) return [];
    await tx.insert(retired).values({ id: grantId, binding }).onConflictDoNothing();
    return await liveFeedEntries(tx, 'workflow_grant', grantId);
  });
}

export function worktreeGrant(
  store: IdentityStore,
  environment: string,
  input: Exclude<WorktreeRequest, { action: 'revoke' }>,
  destination: Destination,
  source: Admission | null,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
) {
  return store.transaction(async tx => {
    const { action, binding } = input;
    const { grantId, ownerId, organizationId } = destination;
    const key = eq(worktrees.id, grantId);
    const match = sql`${worktrees.binding} = ${JSON.stringify(binding)}::jsonb`;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || ${grantId}::uuid::text, 0))`
    );
    const [revoked] = await tx
      .select({ id: retired.id })
      .from(retired)
      .where(eq(retired.id, grantId));
    if (revoked !== undefined) return null;
    await lockSubject(tx, ownerId);
    // Both non-revoke actions mint: `renew` returns a result the caller signs into a fresh
    // org-scoped runtime token, so it fences the prefetched answer exactly as `issue` does.
    await assertAuthorityFence(tx, ownerId, authority);
    const admissionMatch =
      source === null
        ? sql<boolean>`false`
        : sql<boolean>`(${worktrees.accountId} = ${ownerId} and ${worktrees.orgId} is not distinct from ${organizationId}::uuid and ${worktrees.browserSessionId} = ${source.id} and ${worktrees.subjectKid} = ${source.kid} and ${worktrees.subjectIssuedAt} = ${source.issuedAt.toISOString()}::timestamptz)`;
    const storedFields = {
      browser_session_id: worktrees.browserSessionId,
      accountId: worktrees.accountId,
      orgId: worktrees.orgId,
      subjectIssuedAt: worktrees.subjectIssuedAt,
      subjectKid: worktrees.subjectKid,
      destination: worktrees.destination,
      live: sql<boolean>`${worktrees.deadline} > clock_timestamp()`,
      issued_at: sql<number>`extract(epoch from ${worktrees.issuedAt})::double precision`,
      deadline: sql<number>`extract(epoch from ${worktrees.deadline})::double precision`,
      admissionMatches: admissionMatch,
    };
    let stored: WorktreeStoredRow | undefined;
    let verified = false;
    if (action === 'issue') {
      if (source === null) return null;
      const deadline = await browserDeadline(
        tx,
        ownerId,
        organizationId,
        source.id,
        source.issuedAt,
        source.kid,
        authority,
        sessionSso,
        {
          qualifies: sessionDeadline =>
            sql`${sessionDeadline} >= date_trunc('second', now()) + interval '1 second'`,
        }
      );
      if (deadline === undefined) return null;
      const [inserted] = await tx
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
        .onConflictDoNothing()
        .returning(storedFields);
      if (inserted !== undefined) {
        stored = inserted;
        verified = inserted.admissionMatches === true;
      }
    }
    if (stored === undefined) {
      const [existing] = await tx
        .select(storedFields)
        .from(worktrees)
        .where(and(key, match))
        .for('update');
      stored = existing;
      verified = action === 'issue' && existing?.admissionMatches === true;
    }
    if (
      stored === undefined ||
      !stored.live ||
      (action === 'issue' && stored.browser_session_id !== source?.id) ||
      (!verified &&
        (await browserDeadline(
          tx,
          stored.accountId,
          stored.orgId,
          stored.browser_session_id,
          stored.subjectIssuedAt,
          stored.subjectKid,
          authority,
          sessionSso
        )) === undefined)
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

/**
 * One sidebar grant action. `proofKid` is the signing key of the proof a `verify` presents: a key
 * removed since is refused here, even while an isolate's cached key set still serves it.
 */
export function sidebarGrant(
  store: IdentityStore,
  environment: string,
  input: SidebarRequest,
  source: Admission | undefined,
  authority: OrgAuthorityAnswer | null,
  proofKid?: string,
  proofIssuedAt?: number,
  sessionSso?: OrgAuthority | null
) {
  return store.transaction(async tx => {
    const { action, parent } = input;
    const { grantId, ownerId, organizationId } = parent;
    const matches = and(
      eq(sidebar.id, grantId),
      sql`${sidebar.parentBinding} = ${JSON.stringify(parent)}::jsonb`
    );
    // A status read only advertises tools. A shared subject lock keeps it from
    // queueing behind authorization writes; the live predicate below is unchanged.
    if (action === 'status') await lockSubjectShared(tx, ownerId);
    else await lockSubject(tx, ownerId);
    // Status/revoke are read-only/teardown and exempt; minting actions fence the answer.
    if (action === 'register' || action === 'verify' || action === 'derive')
      await assertAuthorityFence(tx, ownerId, authority);
    else if (action === 'status' && (await authorityAnswerFenced(tx, ownerId, authority)))
      return null;
    if (action === 'register' || action === 'revoke') {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('workspace_sidebar_grant:' || ${grantId}::uuid::text, 0))`
      );
    }
    const admissionMatch =
      source === undefined
        ? sql<boolean>`false`
        : sql<boolean>`(${sidebar.accountId} = ${ownerId} and ${sidebar.orgId} is not distinct from ${organizationId}::uuid and ${sidebar.browserSessionId} = ${source.id} and ${sidebar.subjectKid} = ${source.kid} and ${sidebar.subjectIssuedAt} = ${source.issuedAt.toISOString()}::timestamptz)`;
    const storedFields = {
      browserSessionId: sidebar.browserSessionId,
      accountId: sidebar.accountId,
      orgId: sidebar.orgId,
      subjectIssuedAt: sidebar.subjectIssuedAt,
      subjectKid: sidebar.subjectKid,
      endedAt: sidebar.endedAt,
      parent: sidebar.parentBinding,
      live: sql<boolean>`${sidebar.expiresAt} > clock_timestamp()`,
      deadline: sql<number>`extract(epoch from ${sidebar.expiresAt})::double precision`,
      admissionMatches: admissionMatch,
    };
    let stored: SidebarStoredRow | undefined;
    let verified = false;
    if (action === 'register') {
      if (source === undefined) return null;
      const cutoff = sql`to_timestamp(${parent.deadline}::double precision)`;
      const deadline = await browserDeadline(
        tx,
        ownerId,
        organizationId,
        source.id,
        source.issuedAt,
        source.kid,
        authority,
        sessionSso,
        {
          retiredGrantId: grantId,
          qualifies: () =>
            sql`${cutoff} > clock_timestamp() and ${cutoff} <= now() + interval '24 hours'`,
        }
      );
      if (deadline === undefined) return null;
      const admission = {
        browserSessionId: source.id,
        subjectIssuedAt: source.issuedAt.toISOString(),
        subjectKid: source.kid,
        expiresAt: sql`least(${cutoff}, date_trunc('second', ${deadline}::timestamptz))`,
      };
      const [inserted] = await tx
        .insert(sidebar)
        .values({
          id: grantId,
          authorizationId: parent.authorizationId,
          accountId: ownerId,
          orgId: organizationId,
          parentBinding: parent,
          ...admission,
        })
        .onConflictDoNothing()
        .returning(storedFields);
      if (inserted !== undefined) {
        stored = inserted;
        verified = inserted.admissionMatches === true;
      } else {
        const [renewed] = await tx
          .update(sidebar)
          .set(admission)
          .where(
            and(
              matches,
              isNull(sidebar.endedAt),
              lt(sidebar.subjectIssuedAt, admission.subjectIssuedAt)
            )
          )
          .returning(storedFields);
        if (renewed !== undefined) {
          stored = renewed;
          verified = renewed.admissionMatches === true;
        }
      }
    }
    if (stored === undefined) {
      const [existing] = await tx
        .select(storedFields)
        .from(sidebar)
        .where(matches)
        .for(action === 'status' ? 'share' : 'update');
      stored = existing;
      verified = action === 'register' && existing?.admissionMatches === true;
    }
    if (action === 'revoke') {
      if (stored !== undefined && stored.endedAt === null) {
        await tx
          .update(sidebar)
          .set({ endedAt: sql`now()` })
          .where(and(matches, isNull(sidebar.endedAt)));
      } else {
        await tx
          .insert(sidebarRetired)
          .values({ id: grantId, parentBinding: parent })
          .onConflictDoNothing();
      }
      return null;
    }
    if (action === 'status') {
      // The same live predicate `derive` applies below, answered without minting a
      // proof or writing an audit event.
      return {
        allowed:
          stored !== undefined &&
          stored.endedAt === null &&
          stored.live &&
          (await browserDeadline(
            tx,
            stored.accountId,
            stored.orgId,
            stored.browserSessionId,
            stored.subjectIssuedAt,
            stored.subjectKid,
            authority,
            sessionSso
          )) !== undefined,
      };
    }
    if (stored === undefined) return null;
    if (action === 'verify') {
      if (proofKid === undefined || proofIssuedAt === undefined) return null;
      // The proof must not predate the live parent renewal (or, through it, the subject
      // cut-off the renewal passed): an unexpired proof from before a renewal is refused
      // even though the renewed parent itself is live.
      if (proofIssuedAt < Math.floor(Date.parse(stored.subjectIssuedAt) / 1000)) return null;
    }
    if (
      stored.endedAt !== null ||
      !stored.live ||
      (action === 'register' && stored.browserSessionId !== source?.id) ||
      (!verified &&
        (await browserDeadline(
          tx,
          stored.accountId,
          stored.orgId,
          stored.browserSessionId,
          stored.subjectIssuedAt,
          stored.subjectKid,
          authority,
          sessionSso,
          action === 'verify' ? { proofKid } : undefined
        )) === undefined)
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
