import {
  WorkspaceParentBindingSchema,
  type SidebarGrantRequestSchema,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import {
  WorktreeGrantDestinationSchema,
  type WorktreeGrantRequestSchema,
} from '@kilocode/worker-utils/worktree-runtime-grant';
import { and, eq, isNull, lt, notExists, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import { advisoryLockSql } from '../db/advisory-locks';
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
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import {
  authorityAnswerVersion,
  authorityFenceSql,
  authorityForBoundRow,
  browserSessionSatisfiesOrgSso,
  orgAuthorityUnavailable,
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
};

type BrowserDeadlineProbe = {
  subject: string;
  authorityVersion: number | undefined;
  retiredId?: string;
};

type BrowserDeadlineOptions = {
  /** A retired sidebar grant id, refused before the session's SSO checks run. */
  retiredGrantId?: string;
  /** A proof key, refused when revoked in the same predicate as the subject key. */
  proofKid?: string;
  /** A timing predicate evaluated in the SELECT list so SSO checks still run first. */
  qualifies?: (deadline: typeof browserSessions.expiresAt) => SQL;
  /** Fold the authority-fence (and optional tombstone) probe into this statement. */
  probe?: BrowserDeadlineProbe;
};

type BrowserDeadlineOutcome =
  | { kind: 'admitted'; deadline: string }
  | { kind: 'probe'; revoked: boolean; fenced: boolean }
  | { kind: 'refused' };

type BrowserAdmissionValues = {
  sessionId: SQL | string;
  accountId: SQL | string;
  issued: SQL;
  kid: SQL | string;
};

function browserSessionConditions(
  tx: UtsDb,
  values: BrowserAdmissionValues,
  options: BrowserDeadlineOptions = {}
): SQL[] {
  const session = browserSessions;
  const conditions: SQL[] = [
    sql`${session.id} = ${values.sessionId}`,
    sql`${session.accountId} = ${values.accountId}`,
    eq(session.status, 'active'),
    sql`${session.expiresAt} > now() and ${session.idleExpiresAt} > now()`,
    sql`${values.issued} >= date_trunc('second', ${session.handleIssuedAt})`,
    notExists(
      tx
        .select({ kid: runtimeDelegationRevokedKeys.kid })
        .from(runtimeDelegationRevokedKeys)
        .where(
          options.proofKid === undefined
            ? sql`${runtimeDelegationRevokedKeys.kid} = ${values.kid}`
            : sql`${runtimeDelegationRevokedKeys.kid} in (${values.kid}, ${options.proofKid})`
        )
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
  return conditions;
}

function browserAccountConditions(tx: UtsDb, values: BrowserAdmissionValues): SQL[] {
  return [
    eq(accounts.status, 'active'),
    sql`(${isNull(accounts.revokedBefore)} OR ${accounts.revokedBefore} < ${values.issued})`,
    notExists(
      tx
        .select({ id: revocations.subjectId })
        .from(revocations)
        .where(
          and(
            eq(revocations.kind, 'subject'),
            sql`${revocations.subjectId} = ${values.accountId}`,
            sql`${revocations.revokedBefore} >= ${values.issued}`
          )
        )
    ),
  ];
}

type PersonalWorkspaceMeta = {
  flow: 'worktree_grant' | 'workspace_sidebar_grant';
  grantId: string;
};

function browserSessionAdmitted(
  source: {
    orgId: string | null;
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
  },
  authority: OrgAuthorityAnswer | null,
  sessionSso: OrgAuthority | null | undefined,
  personal: PersonalGrantSso = noPersonalGrantSso,
  personalMeta?: PersonalWorkspaceMeta
): boolean {
  if (
    source.orgId !== null &&
    !browserSessionSatisfiesOrgSso(authorityForBoundRow(source.orgId, authority), source)
  )
    return false;
  const proof = {
    connection: source.ssoConnectionId,
    organization: source.ssoOrganizationId,
  };
  if (source.orgId === null) {
    const effectivePersonal =
      personal === noPersonalGrantSso && sessionSso !== undefined
        ? { ...personal, sessionSso }
        : personal;
    return personalGrantSsoAllows(effectivePersonal, proof, {
      flow: personalMeta?.flow ?? 'worktree_grant',
      clientKind: 'first_party',
      ...(personalMeta?.grantId === undefined ? {} : { grantId: personalMeta.grantId }),
    });
  }
  // The parent session's original WorkOS connection must still be live, whatever the
  // organization's SSO policy: a disabled or rotated connection ends derived grants from it.
  return originalConnectionLive(sessionSso, proof);
}

async function browserDeadline(
  tx: UtsDb,
  ownerId: string,
  orgId: string | null,
  id: string,
  issuedAt: string | Date,
  kid: string,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  options: BrowserDeadlineOptions = {},
  personal: PersonalGrantSso = noPersonalGrantSso,
  personalMeta?: PersonalWorkspaceMeta
): Promise<BrowserDeadlineOutcome> {
  const issued = sql`${issuedAt instanceof Date ? issuedAt.toISOString() : issuedAt}::timestamptz`;
  const session = browserSessions;
  const values = { sessionId: id, accountId: ownerId, issued, kid };
  const conditions = [
    ...browserSessionConditions(tx, values, options),
    ...browserAccountConditions(tx, values),
  ];
  const qualifies = options.qualifies?.(session.expiresAt) ?? sql<boolean>`true`;
  const probe = options.probe;
  const [source] = await tx
    .select({
      deadline: session.expiresAt,
      qualifies,
      ssoConnectionId: session.ssoConnectionId,
      ssoOrganizationId: session.ssoOrganizationId,
      revoked:
        probe?.retiredId === undefined
          ? sql<boolean>`false`
          : sql<boolean>`EXISTS (SELECT 1 FROM ${retired} WHERE ${retired.id} = ${probe.retiredId})`,
      fenced:
        probe === undefined
          ? sql<boolean>`false`
          : authorityFenceSql(probe.subject, probe.authorityVersion),
    })
    .from(session)
    .innerJoin(accounts, eq(accounts.id, session.accountId))
    .where(and(...conditions));
  if (source === undefined) return { kind: 'refused' };
  if (source.revoked === true || source.fenced === true)
    return { kind: 'probe', revoked: source.revoked === true, fenced: source.fenced === true };
  if (!browserSessionAdmitted({ ...source, orgId }, authority, sessionSso, personal, personalMeta))
    return { kind: 'refused' };
  if (source.qualifies !== true) return { kind: 'refused' };
  return { kind: 'admitted', deadline: source.deadline };
}

async function worktreeProbe(
  tx: UtsDb,
  probe: Required<Pick<BrowserDeadlineProbe, 'subject' | 'retiredId'>> & {
    authorityVersion: number | undefined;
  }
): Promise<{ revoked: boolean; fenced: boolean }> {
  const {
    rows: [row],
  } = await tx.execute<{ revoked: boolean; fenced: boolean }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM ${retired} WHERE ${retired.id} = ${probe.retiredId}) AS revoked,
      (${authorityFenceSql(probe.subject, probe.authorityVersion)}) AS fenced
  `);
  return { revoked: row?.revoked === true, fenced: row?.fenced === true };
}

async function subjectFenced(
  tx: UtsDb,
  subject: string,
  authorityVersion: number | undefined
): Promise<boolean> {
  const { rows } = await tx.execute<{ fenced: boolean }>(sql`
    SELECT (${authorityFenceSql(subject, authorityVersion)}) AS fenced
  `);
  return rows[0]?.fenced === true;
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
      sql`select ${advisoryLockSql('worktreeRuntimeGrant', sql`${grantId}::uuid::text`, 'exclusive')}`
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
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
) {
  return store.transaction(async tx => {
    const { action, binding } = input;
    const { grantId, ownerId, organizationId } = destination;
    if (
      action === 'issue' &&
      source !== null &&
      source.id.toLowerCase() === grantId.toLowerCase()
    ) {
      return null;
    }
    const key = eq(worktrees.id, grantId);
    const match = sql`${worktrees.binding} = ${JSON.stringify(binding)}::jsonb`;
    const subjectLock = advisoryLockSql('subject', sql`${ownerId}::text`, 'shared');
    const grantLock = advisoryLockSql(
      'worktreeRuntimeGrant',
      sql`${grantId}::uuid::text`,
      action === 'issue' ? 'exclusive' : 'shared'
    );
    await tx.execute(sql`select ${subjectLock}, ${grantLock}`);
    const authorityVersion = authorityAnswerVersion(authority);
    const probe = { subject: ownerId, authorityVersion, retiredId: grantId };
    // Both non-revoke actions mint: `renew` returns a result the caller signs into a fresh
    // org-scoped runtime token, so it fences the prefetched answer exactly as `issue` does.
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
    };
    let stored: WorktreeStoredRow | undefined;
    if (action === 'issue') {
      if (source === null) {
        const existingProbe = await worktreeProbe(tx, probe);
        if (existingProbe.revoked) return null;
        if (existingProbe.fenced) orgAuthorityUnavailable();
        return null;
      }
      const personalMeta: PersonalWorkspaceMeta = { flow: 'worktree_grant', grantId };
      const admission = await browserDeadline(
        tx,
        ownerId,
        organizationId,
        source.id,
        source.issuedAt,
        source.kid,
        authority,
        sessionSso,
        {
          probe,
          qualifies: sessionDeadline =>
            sql`${sessionDeadline} >= date_trunc('second', now()) + interval '1 second'`,
        },
        personal,
        personalMeta
      );
      if (admission.kind === 'probe') {
        if (admission.revoked) return null;
        orgAuthorityUnavailable();
      }
      if (admission.kind === 'refused') {
        const existingProbe = await worktreeProbe(tx, probe);
        if (existingProbe.revoked) return null;
        if (existingProbe.fenced) orgAuthorityUnavailable();
        return null;
      }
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
          deadline: sql`least(date_trunc('second', ${admission.deadline}::timestamptz), date_trunc('second', now()) + interval '24 hours')`,
        })
        .onConflictDoNothing()
        .returning(storedFields);
      if (inserted !== undefined) stored = inserted;
      if (stored === undefined) {
        const [existing] = await tx
          .select(storedFields)
          .from(worktrees)
          .where(and(key, match))
          .for('share');
        stored = existing;
      }
      if (
        stored === undefined ||
        !stored.live ||
        stored.browser_session_id !== source.id ||
        (
          await browserDeadline(
            tx,
            stored.accountId,
            stored.orgId,
            stored.browser_session_id,
            stored.subjectIssuedAt,
            stored.subjectKid,
            authority,
            sessionSso,
            {},
            personal,
            personalMeta
          )
        ).kind !== 'admitted'
      )
        return null;
    } else {
      // PostgreSQL rejects schema-qualified names in FOR SHARE OF, so lock the grant row
      // through an unqualified table alias.
      const grant = alias(worktrees, 'worktree_runtime_grants');
      const issued = sql`${grant.subjectIssuedAt}::timestamptz`;
      const values = {
        sessionId: sql`${grant.browserSessionId}`,
        accountId: sql`${grant.accountId}`,
        issued,
        kid: sql`${grant.subjectKid}`,
      };
      const [row] = await tx
        .select({
          browser_session_id: grant.browserSessionId,
          accountId: grant.accountId,
          orgId: grant.orgId,
          subjectIssuedAt: grant.subjectIssuedAt,
          subjectKid: grant.subjectKid,
          destination: grant.destination,
          live: sql<boolean>`${grant.deadline} > clock_timestamp()`,
          issued_at: sql<number>`extract(epoch from ${grant.issuedAt})::double precision`,
          deadline: sql<number>`extract(epoch from ${grant.deadline})::double precision`,
          revoked: sql<boolean>`EXISTS (SELECT 1 FROM ${retired} WHERE ${retired.id} = ${grantId})`,
          fenced: authorityFenceSql(ownerId, authorityVersion),
          ssoConnectionId: browserSessions.ssoConnectionId,
          ssoOrganizationId: browserSessions.ssoOrganizationId,
        })
        .from(grant)
        .innerJoin(browserSessions, and(...browserSessionConditions(tx, values)))
        .innerJoin(
          accounts,
          and(
            sql`${accounts.id} = ${browserSessions.accountId}`,
            ...browserAccountConditions(tx, values)
          )
        )
        .where(
          and(eq(grant.id, grantId), sql`${grant.binding} = ${JSON.stringify(binding)}::jsonb`)
        )
        .for('share', { of: grant });
      if (row === undefined) {
        const existingProbe = await worktreeProbe(tx, probe);
        if (existingProbe.revoked) return null;
        if (existingProbe.fenced) orgAuthorityUnavailable();
        return null;
      }
      if (row.revoked) return null;
      if (row.fenced) orgAuthorityUnavailable();
      if (
        !row.live ||
        !browserSessionAdmitted(row, authority, sessionSso, personal, {
          flow: 'worktree_grant',
          grantId,
        })
      )
        return null;
      stored = row;
    }
    const storedDestination = WorktreeGrantDestinationSchema.parse(stored.destination);
    if (storedDestination.grantId.toLowerCase() === stored.browser_session_id.toLowerCase()) {
      return null;
    }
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
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
) {
  return store.transaction(async tx => {
    const { action, parent } = input;
    const { grantId, ownerId, organizationId } = parent;
    const matches = and(
      eq(sidebar.id, grantId),
      sql`${sidebar.parentBinding} = ${JSON.stringify(parent)}::jsonb`
    );
    const subjectLock = advisoryLockSql('subject', sql`${ownerId}::text`, 'shared');
    const grantLock = advisoryLockSql(
      'workspaceSidebarGrant',
      sql`${grantId}::uuid::text`,
      action === 'register' || action === 'revoke' ? 'exclusive' : 'shared'
    );
    await tx.execute(sql`select ${subjectLock}, ${grantLock}`);
    const authorityVersion = authorityAnswerVersion(authority);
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
    };
    let stored: SidebarStoredRow | undefined;
    if (action === 'revoke') {
      const [ended] = await tx
        .update(sidebar)
        .set({ endedAt: sql`now()` })
        .where(and(matches, isNull(sidebar.endedAt)))
        .returning({ id: sidebar.id });
      if (ended === undefined) {
        await tx
          .insert(sidebarRetired)
          .values({ id: grantId, parentBinding: parent })
          .onConflictDoNothing();
      }
      return null;
    }
    if (action === 'register') {
      if (source === undefined) {
        if (await subjectFenced(tx, ownerId, authorityVersion)) orgAuthorityUnavailable();
        return null;
      }
      const cutoff = sql`to_timestamp(${parent.deadline}::double precision)`;
      const personalMeta: PersonalWorkspaceMeta = { flow: 'workspace_sidebar_grant', grantId };
      const admissionOutcome = await browserDeadline(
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
          probe: { subject: ownerId, authorityVersion },
          qualifies: () =>
            sql`${cutoff} > clock_timestamp() and ${cutoff} <= now() + interval '24 hours'`,
        },
        personal,
        personalMeta
      );
      if (admissionOutcome.kind === 'probe') {
        if (admissionOutcome.revoked) return null;
        orgAuthorityUnavailable();
      }
      if (admissionOutcome.kind === 'refused') {
        if (await subjectFenced(tx, ownerId, authorityVersion)) orgAuthorityUnavailable();
        return null;
      }
      const admission = {
        browserSessionId: source.id,
        subjectIssuedAt: source.issuedAt.toISOString(),
        subjectKid: source.kid,
        expiresAt: sql`least(${cutoff}, date_trunc('second', ${admissionOutcome.deadline}::timestamptz))`,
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
        if (renewed !== undefined) stored = renewed;
      }
      if (stored === undefined) {
        const [existing] = await tx.select(storedFields).from(sidebar).where(matches).for('share');
        stored = existing;
      }
      if (
        stored === undefined ||
        stored.endedAt !== null ||
        !stored.live ||
        stored.browserSessionId !== source.id ||
        (
          await browserDeadline(
            tx,
            stored.accountId,
            stored.orgId,
            stored.browserSessionId,
            stored.subjectIssuedAt,
            stored.subjectKid,
            authority,
            sessionSso,
            {},
            personal,
            personalMeta
          )
        ).kind !== 'admitted'
      )
        return null;
    } else {
      // PostgreSQL rejects schema-qualified names in FOR SHARE OF, so lock the grant row
      // through an unqualified table alias.
      const grant = alias(sidebar, 'workspace_sidebar_grants');
      const values = {
        sessionId: sql`${grant.browserSessionId}`,
        accountId: sql`${grant.accountId}`,
        issued: sql`${grant.subjectIssuedAt}::timestamptz`,
        kid: sql`${grant.subjectKid}`,
      };
      const [row] = await tx
        .select({
          browserSessionId: grant.browserSessionId,
          accountId: grant.accountId,
          orgId: grant.orgId,
          subjectIssuedAt: grant.subjectIssuedAt,
          subjectKid: grant.subjectKid,
          endedAt: grant.endedAt,
          parent: grant.parentBinding,
          live: sql<boolean>`${grant.expiresAt} > clock_timestamp()`,
          deadline: sql<number>`extract(epoch from ${grant.expiresAt})::double precision`,
          fenced: authorityFenceSql(ownerId, authorityVersion),
          ssoConnectionId: browserSessions.ssoConnectionId,
          ssoOrganizationId: browserSessions.ssoOrganizationId,
        })
        .from(grant)
        .innerJoin(
          browserSessions,
          and(...browserSessionConditions(tx, values, action === 'verify' ? { proofKid } : {}))
        )
        .innerJoin(
          accounts,
          and(
            sql`${accounts.id} = ${browserSessions.accountId}`,
            ...browserAccountConditions(tx, values)
          )
        )
        .where(
          and(eq(grant.id, grantId), sql`${grant.parentBinding} = ${JSON.stringify(parent)}::jsonb`)
        )
        .for('share', { of: grant });
      if (row === undefined) {
        if (await subjectFenced(tx, ownerId, authorityVersion)) {
          return action === 'status' ? null : orgAuthorityUnavailable();
        }
        return action === 'status' ? { allowed: false } : null;
      }
      if (row.fenced) return action === 'status' ? null : orgAuthorityUnavailable();
      stored = row;
      const personalMeta: PersonalWorkspaceMeta = { flow: 'workspace_sidebar_grant', grantId };
      if (action === 'status') {
        // The same live predicate `derive` applies below, answered without minting a
        // proof or writing an audit event.
        if (row.endedAt !== null || !row.live) return { allowed: false };
        return {
          allowed: browserSessionAdmitted(row, authority, sessionSso, personal, personalMeta),
        };
      }
      if (action === 'verify') {
        if (proofKid === undefined || proofIssuedAt === undefined) return null;
        // The proof must not predate the live parent renewal (or, through it, the subject
        // cut-off the renewal passed): an unexpired proof from before a renewal is refused
        // even though the renewed parent itself is live.
        if (proofIssuedAt < Math.floor(Date.parse(row.subjectIssuedAt) / 1000)) return null;
      }
      if (
        row.endedAt !== null ||
        !row.live ||
        !browserSessionAdmitted(row, authority, sessionSso, personal, personalMeta)
      )
        return null;
    }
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
