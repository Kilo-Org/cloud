import {
  deriveMigratedGitForgeGrantId,
  isCanonicalGitForgeGrantScopeSet,
  type UtsEnvironment,
  type UtsOrgRole,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, isNull, sql, type Column, type SQL } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { JtiUse } from '../bff/client-auth';
import { acceptClientAssertion, lockWebSessionForWrite } from '../bff/session-queries';
import {
  IdentityStoreError,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import {
  accounts,
  auditEvents,
  authorityHolds,
  browserSessions,
  retiredWorkflowMigrations,
  revocations,
  workflowGrants,
  workSources,
} from '../db/schema';
import type { FeedEntry } from '../revocation/entries';
import { feedEntriesOfTransaction, liveFeedEntries } from '../revocation/store';
import { handleAccountId, workflowGrantBinding } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  type AuthorityPorts,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import { lockSubject, lockSubjectShared } from '../subjects/authority-locks';
import {
  browserSessionSatisfiesOrgSso,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';

export type WorkflowGrantInput = {
  environment: UtsEnvironment;
  handleHash: Uint8Array;
  assertion: JtiUse;
  purpose: string;
  requestingWorkload: string;
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
  orgId: string | null;
};

type WorkflowGrantRefusal = {
  outcome: 'invalid_session' | 'org_denied' | 'assertion_replay' | 'account_held';
};

export type CreateWorkflowGrantResult =
  | { outcome: 'created'; grantId: string }
  | WorkflowGrantRefusal;

type WorkflowAuthorizer = {
  id: string;
  accountId: string;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
};

export type MintWorkflowTokenInput = {
  environment: UtsEnvironment;
  workload: string;
  grantId: string;
  scope: string;
  /** The purposes the caller's policy allows for this scope; the grant's purpose must be one. */
  purposes: readonly string[];
  lifetimeSeconds: number;
};

export type MintWorkflowTokenResult =
  | {
      outcome: 'issued';
      tokenId: string;
      subjectId: string;
      orgId: string | null;
      purpose: string;
      grantId: string;
    }
  | {
      outcome:
        | 'grant_inactive'
        | 'wrong_workload'
        | 'account_inactive'
        | 'membership_denied'
        | 'scope_not_granted'
        | 'purpose_not_allowed';
    };

/**
 * One audited `git-forge` migration mint: a pre-existing connection's owner and the exact scopes
 * its live code mints. The caller is the verified STS workload (`web` in production).
 */
export type MigrateGitForgeGrantInput = {
  environment: UtsEnvironment;
  accountId: string;
  scopes: readonly string[];
  org: string | null;
  /** The instant the connection's owner last authorized it, as the Web backfill read it. */
  authorizedAt: string;
  /** The backfill checkpoint's key; the grant id is derived from it, so replays are idempotent. */
  idempotencyKey: string;
  migratedByWorkload: string;
};

export type MigrateGitForgeGrantResult =
  | { outcome: 'created'; grantId: string }
  | { outcome: 'subject_not_found'; absent?: boolean }
  | {
      outcome:
        | 'invalid_scopes'
        | 'invalid_request'
        | 'subject_revoked'
        | 'org_denied'
        | 'sso_required';
    };

/**
 * The fields that identify one migration grant for its revocation: its id, or the request fields
 * the id is derived from. The derived arm retires a grant the backfill never learned the id of.
 */
export type MigratedGitForgeGrantRevocation = {
  environment: UtsEnvironment;
  accountId: string;
  revokedByWorkload: string;
} & (
  | { grantId: string }
  | { idempotencyKey: string; scopes: readonly string[]; org: string | null }
);

export type WorkflowGrantStore = {
  create(input: WorkflowGrantInput): Promise<CreateWorkflowGrantResult>;
  /** The audited server-side migration mint of one pre-existing `git-forge` connection. */
  migrateGitForgeGrant(input: MigrateGitForgeGrantInput): Promise<MigrateGitForgeGrantResult>;
  /**
   * Ends one migration grant the backfill created; a browser consent is never ended here.
   * `unproven`: an active grant that names no provenance at all (no `server_migration` flag and
   * no creation audit row left), so neither its retirement nor its refusal is certain.
   */
  revokeMigratedGitForgeGrant(
    input: MigratedGitForgeGrantRevocation
  ): Promise<FeedEntry[] | { outcome: 'unproven' }>;
  mint(input: MintWorkflowTokenInput): Promise<MintWorkflowTokenResult>;
  /** Ends the organization's Bitbucket workspace access-token grant; see the migration. */
  revokeBitbucketWorkspaceAccessToken(input: {
    environment: UtsEnvironment;
    grantId: string;
    organizationId: string;
  }): Promise<FeedEntry[]>;
  revokeBitbucketCodeReview(input: {
    environment: UtsEnvironment;
    grantId: string;
    organizationId: string;
  }): Promise<FeedEntry[]>;
};

/** Runs `work` with the workflow-grant store of one identity-store connection. */
export type WorkflowGrantAccess = <Result>(
  work: (store: WorkflowGrantStore) => Promise<Result>
) => Promise<Result>;

const workloadName = /^[a-z][a-z0-9-]{0,62}$/;
const scopeName = /^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9_.-]{0,62}$/;

/** How far ahead of this server the Web backfill's `authorized_at` may be. */
const AUTHORIZED_AT_CLOCK_SKEW_MS = 5 * 60_000;

function invalidInput(): never {
  throw new IdentityStoreError('permanent', {
    sqlState: '22023',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

function audiences(scopes: readonly string[]) {
  return scopes.map(scope => scope.slice(0, scope.indexOf(':')));
}

function allowsScopes(scopes: readonly string[], role: UtsOrgRole | null) {
  return scopes.every(scope => {
    const subjects = utsScopeEntry(scope)?.subjects;
    return (
      subjects?.kind !== 'org_member' ||
      subjects.roles === 'any' ||
      (role !== null && subjects.roles.includes(role))
    );
  });
}

/**
 * The subject's own revocation cutoff and its subject-wide revocation row, against `issuedAt`.
 * The accounts columns are fully qualified: Drizzle drops the table qualifier in a single-table
 * select, and a bare `"id"` inside the subquery would resolve to `uts.revocations.id`.
 */
function subjectNotRevoked(issuedAt: Column | SQL) {
  return sql<boolean>`(("uts"."accounts"."revoked_before" >= ${issuedAt}) is not true
    and not exists (select 1 from ${revocations}
      where ${revocations.kind} = 'subject'
        and ${revocations.subjectId} = "uts"."accounts"."id"
        and ${revocations.revokedBefore} >= ${issuedAt}))`;
}

export async function admitWorkflowAuthorizer(
  tx: UtsDb,
  input: WorkflowGrantInput,
  authority: OrgAuthorityAnswer | null
): Promise<{ outcome: 'admitted'; live: WorkflowAuthorizer } | WorkflowGrantRefusal> {
  if (
    !workloadName.test(input.purpose) ||
    !workloadName.test(input.requestingWorkload) ||
    input.scopes.length === 0 ||
    input.scopes.length > 64 ||
    input.scopes.some(
      (scope, i) => !scopeName.test(scope) || (i > 0 && scope <= input.scopes[i - 1])
    )
  )
    invalidInput();

  const state = await lockWebSessionForWrite(tx, input.handleHash);
  if (state?.sessionLive && state.accountHeld) return { outcome: 'account_held' };
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
    return { outcome: 'assertion_replay' };
  if (!state?.sessionLive || !state.accountActive) return { outcome: 'invalid_session' };
  const live = state.session;
  const { orgId, scopes } = input;
  if (orgId === null) {
    if (!allowsScopes(scopes, null)) return { outcome: 'org_denied' };
  } else if (
    !orgAuthorityIsMember(authority) ||
    !allowsScopes(scopes, orgAuthorityRole(authority)) ||
    !browserSessionSatisfiesOrgSso(authority, live)
  ) {
    return { outcome: 'org_denied' };
  }
  return { outcome: 'admitted', live };
}

export async function insertWorkflowGrant(
  tx: UtsDb,
  input: WorkflowGrantInput,
  live: WorkflowAuthorizer,
  sourceBound: boolean
): Promise<{ outcome: 'created'; grantId: string }> {
  const { orgId, scopes } = input;
  const grantId = crypto.randomUUID();
  await tx.execute(sql`
    insert into ${workflowGrants}
      (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id, source_bound, sso_connection_id, sso_organization_id)
    values (${grantId}, ${live.accountId}, ${input.purpose}, ${input.requestingWorkload},
      'kilo-web', ${sql.param(scopes)}, ${orgId}, ${sourceBound},
      ${orgId === null ? null : live.ssoConnectionId}, ${orgId === null ? null : live.ssoOrganizationId})
  `);
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.workflow_grant.created',
    classUid: 3002,
    activityId: 1,
    outcome: 'success',
    accountId: live.accountId,
    attributes: {
      clientId: 'kilo-web',
      clientKind: 'confidential_web',
      grantId,
      purpose: input.purpose,
      requestingWorkload: input.requestingWorkload,
      scopes: [...scopes],
      audiences: audiences(scopes),
      sessionId: live.id,
      org: orgId,
    },
  });
  return { outcome: 'created', grantId };
}

/**
 * One `git-forge` grant minted for an existing connection, with the creation audit event the
 * `workflow_grant_creation_audited` trigger requires in the same transaction. The caller is a
 * verified STS workload (`web` in production), never a browser session: only one connection's
 * canonical scope set is mintable, and only for a subject the organization still admits and whose
 * authorization no later revocation outlived.
 */
export async function migrateGitForgeGrant(
  tx: UtsDb,
  input: MigrateGitForgeGrantInput,
  authority: OrgAuthorityAnswer | null
): Promise<MigrateGitForgeGrantResult> {
  if (!isCanonicalGitForgeGrantScopeSet(input.scopes, input.org))
    return { outcome: 'invalid_scopes' };
  const authorizedAt = Date.parse(input.authorizedAt);
  if (!Number.isFinite(authorizedAt) || authorizedAt > Date.now() + AUTHORIZED_AT_CLOCK_SKEW_MS)
    return { outcome: 'invalid_request' };
  const scopes = [...input.scopes].sort();
  const grantId = await deriveMigratedGitForgeGrantId({
    environment: input.environment,
    accountId: input.accountId,
    org: input.org,
    scopes,
    idempotencyKey: input.idempotencyKey,
  });
  await lockSubject(tx, input.accountId);
  // One statement after the subject lock reads the account standing, its revocation cutoff and
  // any prepared authority hold together: the anchor keeps the row when the account is absent, so
  // a prepared hold still answers the retryable refusal below instead of `subject_not_found`.
  // `accounts` carries no alias here, so `subjectNotRevoked`'s qualified `"uts"."accounts"`
  // references stay valid; only the holds subquery takes an alias.
  const { rows } = await tx.execute<{
    account_status: string | null;
    not_revoked: boolean | null;
    held: boolean;
  }>(sql`
    SELECT ${accounts.status} AS account_status,
      (${subjectNotRevoked(sql`${input.authorizedAt}::timestamptz`)}) AS not_revoked,
      EXISTS (
        SELECT 1 FROM ${authorityHolds} AS h
        WHERE h.subject = ${input.accountId} AND h.state = 'prepared'
      ) AS held
    FROM (SELECT 1) AS anchor
    LEFT JOIN ${accounts} ON ${accounts.id} = ${input.accountId}`);
  const subject = rows[0];
  if (subject?.held === true) orgAuthorityUnavailable();
  if (subject?.account_status === null || subject?.account_status === undefined) {
    return { outcome: 'subject_not_found', absent: true };
  }
  if (subject.account_status !== 'active') return { outcome: 'subject_not_found' };
  // No grant may outlive a revocation that fell after the connection was authorized.
  if (!subject.not_revoked) return { outcome: 'subject_revoked' };
  let role: UtsOrgRole | null = null;
  if (input.org !== null) {
    const requirement = selectedOrgSsoRequirement(authority);
    if (requirement === 'not_member') return { outcome: 'org_denied' };
    // A backfill never stands in for the SSO sign-in an enforcing organization requires.
    if (requirement === 'required') return { outcome: 'sso_required' };
    role = orgAuthorityRole(authority);
  }
  if (!allowsScopes(scopes, role)) return { outcome: 'org_denied' };
  // A retirement that ran while no grant row existed left this cancellation tombstone: a delayed
  // or replayed mint must never create the grant the backfill already abandoned. The tombstone
  // names the abandoning account as well as the grant, so a cancellation recorded against another
  // account never blocks the grant's real owner. The feed entry expires with its 20-minute window,
  // so the durable table is the answer that outlives it; the feed row still covers a cancellation
  // an older Worker recorded before the table existed.
  const [retired] = await tx
    .select({ grantId: retiredWorkflowMigrations.grantId })
    .from(retiredWorkflowMigrations)
    .where(
      and(
        eq(retiredWorkflowMigrations.grantId, grantId),
        eq(retiredWorkflowMigrations.accountId, input.accountId)
      )
    )
    .limit(1);
  if (retired !== undefined) return { outcome: 'subject_revoked' };
  const [tombstone] = await tx
    .select({ id: revocations.id })
    .from(revocations)
    .where(and(eq(revocations.kind, 'workflow_grant'), eq(revocations.subjectId, grantId)))
    .limit(1);
  if (tombstone !== undefined) return { outcome: 'subject_revoked' };
  const [existing] = await tx
    .select({
      accountId: workflowGrants.accountId,
      orgId: workflowGrants.orgId,
      purpose: workflowGrants.purpose,
      requestingWorkload: workflowGrants.requestingWorkload,
      allowedScopes: workflowGrants.allowedScopes,
      status: workflowGrants.status,
      createdAt: workflowGrants.createdAt,
      serverMigration: workflowGrants.serverMigration,
    })
    .from(workflowGrants)
    .where(eq(workflowGrants.id, grantId))
    .limit(1);
  if (existing !== undefined) {
    // A replay of the same backfill step addresses the grant it already minted, with no second
    // grant and no second creation audit. A mismatched or already revoked grant is never
    // resurrected, so the replay learns the grant is gone.
    const matches =
      existing.accountId === input.accountId &&
      existing.orgId === input.org &&
      existing.purpose === 'git-forge' &&
      existing.requestingWorkload === 'web' &&
      existing.allowedScopes.length === scopes.length &&
      existing.allowedScopes.every((scope, i) => scope === scopes[i]);
    if (
      existing.status === 'active' &&
      matches &&
      (existing.serverMigration ||
        (await grantProvenance(tx, grantId, input.accountId, existing.createdAt)) ===
          'server_migration')
    ) {
      return { outcome: 'created', grantId };
    }
    return { outcome: 'subject_revoked' };
  }
  await tx.execute(sql`
    insert into ${workflowGrants}
      (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id, source_bound,
        server_migration)
    values (${grantId}, ${input.accountId}, 'git-forge', 'web',
      'kilo-web', ${sql.param(scopes)}, ${input.org}, false, true)
  `);
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.workflow_grant.created',
    classUid: 3002,
    activityId: 1,
    outcome: 'success',
    accountId: input.accountId,
    actor: { kind: 'workload', id: input.migratedByWorkload },
    attributes: {
      clientId: 'kilo-web',
      clientKind: 'confidential_web',
      grantId,
      purpose: 'git-forge',
      requestingWorkload: 'web',
      scopes,
      audiences: audiences(scopes),
      source: 'server_migration',
      migratedByWorkload: input.migratedByWorkload,
      idempotencyKey: input.idempotencyKey,
    },
  });
  return { outcome: 'created', grantId };
}

/** Revoke and record the bearer feed entry together before the enclosing audit and commit. */
export async function revokeWorkflowGrant(tx: UtsDb, grantId: string, accountId?: string) {
  const [ended] = await tx
    .update(workflowGrants)
    .set({ status: 'revoked', revokedAt: sql`now()` })
    .where(
      and(
        eq(workflowGrants.id, grantId),
        eq(workflowGrants.status, 'active'),
        accountId === undefined ? undefined : eq(workflowGrants.accountId, accountId)
      )
    )
    .returning({ id: workflowGrants.id });
  if (ended) {
    await tx.execute(sql`
      insert into ${revocations} (kind, subject_id, feed_expires_at)
      values ('workflow_grant', ${ended.id}, now() + interval '20 minutes')
      on conflict (kind, subject_id) do nothing
    `);
  }
  return ended;
}

/**
 * Where the named account's grant came from, by the creation audit event its mint wrote: the
 * audited migration (`source: server_migration`) or a browser consent (a session, no source).
 * Null when no creation event is left, as for an older grant whose audit partition aged out. The
 * grant's own transaction timestamp bounds the read to its one audit partition.
 */
async function grantProvenance(
  tx: UtsDb,
  grantId: string,
  accountId: string,
  createdAt: string
): Promise<'server_migration' | 'browser' | null> {
  const [created] = await tx
    .select({
      source: sql<string | null>`${auditEvents.event} -> 'data' -> 'attributes' ->> 'source'`,
    })
    .from(auditEvents)
    .where(
      and(
        sql`${auditEvents.createdAt} between ${createdAt}::timestamptz - interval '1 minute'
          and ${createdAt}::timestamptz + interval '1 minute'`,
        eq(auditEvents.eventType, 'ai.kilo.uts.workflow_grant.created'),
        eq(auditEvents.accountId, accountId),
        sql`${auditEvents.event} -> 'data' -> 'attributes' ->> 'grantId' = ${grantId}`
      )
    )
    .limit(1);
  if (created === undefined) return null;
  return created.source === 'server_migration' ? 'server_migration' : 'browser';
}

type WorkflowGrantSsoProof = { connection: string; organization: string };

/**
 * The SSO proof the browser session that consented this grant carried. The proof columns were
 * added after some org-bound grants existed, so those rows store NULL even though their consent
 * was admitted under the organization's SSO requirement. The creation audit event names the
 * session; its proof is the fact the mint compares with the organization's live authority.
 * The session need not be live: its proof is historical, and the live comparison decides.
 */
async function creationSessionSsoProof(
  tx: UtsDb,
  grant: { grantId: string; accountId: string; createdAt: string }
): Promise<WorkflowGrantSsoProof | null> {
  const [created] = await tx
    .select({
      sessionId: sql<string | null>`${auditEvents.event} -> 'data' -> 'attributes' ->> 'sessionId'`,
    })
    .from(auditEvents)
    .where(
      and(
        sql`${auditEvents.createdAt} between ${grant.createdAt}::timestamptz - interval '1 minute'
          and ${grant.createdAt}::timestamptz + interval '1 minute'`,
        eq(auditEvents.eventType, 'ai.kilo.uts.workflow_grant.created'),
        eq(auditEvents.accountId, grant.accountId),
        sql`${auditEvents.event} -> 'data' -> 'attributes' ->> 'grantId' = ${grant.grantId}`
      )
    )
    .limit(1);
  if (!created?.sessionId) return null;
  const [session] = await tx
    .select({
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
    })
    .from(browserSessions)
    .where(
      and(eq(browserSessions.id, created.sessionId), eq(browserSessions.accountId, grant.accountId))
    )
    .limit(1);
  return session?.connection && session.organization
    ? { connection: session.connection, organization: session.organization }
    : null;
}

type BitbucketRevocation = { environment: UtsEnvironment; grantId: string; organizationId: string };

async function revokeBitbucketGrant(tx: UtsDb, input: BitbucketRevocation, codeReview: boolean) {
  const grantId = input.grantId.toLowerCase();
  const orgId = input.organizationId.toLowerCase();
  const scopes = codeReview
    ? [
        'git-token-service:bitbucket.code-review.pull-request',
        'git-token-service:bitbucket.code-review.webhooks.delete',
        'git-token-service:bitbucket.code-review.webhooks.ensure',
      ]
    : ['git-token-service:bitbucket.workspace-access-token'];
  const g = workflowGrants;
  const [grant] = await tx
    .select({ accountId: g.accountId, status: g.status })
    .from(g)
    .where(
      and(
        eq(g.id, grantId),
        eq(g.orgId, orgId),
        eq(g.purpose, 'git-forge'),
        eq(g.requestingWorkload, 'web'),
        sql`${g.allowedScopes} = ${sql.param(scopes)}::text[]`
      )
    )
    .for('update');
  if (!grant) return [];
  if (grant.status === 'active') {
    await revokeWorkflowGrant(tx, grantId);
    await writeAuditEvent(tx, {
      environment: input.environment,
      type: 'ai.kilo.uts.workflow_grant.revoked',
      classUid: 3002,
      activityId: 2,
      outcome: 'success',
      outcomeDetail: codeReview ? 'web' : null,
      accountId: grant.accountId,
      attributes: {
        grantIds: [grantId],
        org: orgId,
        ...(codeReview ? {} : { requestingWorkload: 'web' }),
      },
    });
    if (codeReview) return feedEntriesOfTransaction(tx);
  }
  return liveFeedEntries(tx, 'workflow_grant', grantId);
}

/**
 * Ends one migration grant for the caller that abandoned its backfill. The grant must be the
 * `git-forge` grant of the named account, and it must be a server migration: the grant's own
 * `server_migration` flag proves it for every row minted since the flag existed, and the creation
 * audit event the migration wrote proves it for an older row while its audit partition is kept. A
 * grant a browser consented to is never ended here. A second call answers the live feed entry of
 * the already ended grant. A retirement that finds no row leaves a durable cancellation tombstone
 * bound to the abandoning account, so a delayed mint of that account can never create that grant
 * afterwards; another account's cancellation of the same id never blocks the real owner. The
 * subject lock serializes the retirement against the mint it may cancel.
 */
async function revokeMigratedGitForgeGrant(
  tx: UtsDb,
  input: MigratedGitForgeGrantRevocation
): Promise<FeedEntry[] | { outcome: 'unproven' }> {
  let grantId: string;
  if ('grantId' in input) {
    grantId = input.grantId.toLowerCase();
  } else {
    // The caller may not know the grant id: the same connection fields derive it. A scope set
    // that names no connection derives no grant.
    const derivedScopes = [...input.scopes].sort();
    if (!isCanonicalGitForgeGrantScopeSet(derivedScopes, input.org)) return [];
    grantId = await deriveMigratedGitForgeGrantId({
      environment: input.environment,
      accountId: input.accountId,
      org: input.org,
      scopes: derivedScopes,
      idempotencyKey: input.idempotencyKey,
    });
  }
  await lockSubject(tx, input.accountId);
  const g = workflowGrants;
  const [grant] = await tx
    .select({
      accountId: g.accountId,
      purpose: g.purpose,
      requestingWorkload: g.requestingWorkload,
      status: g.status,
      createdAt: g.createdAt,
      serverMigration: g.serverMigration,
    })
    .from(g)
    .where(eq(g.id, grantId))
    .for('update');
  if (grant === undefined) {
    // No row yet: a delayed or crashed mint may still create this exact grant, so the
    // abandonment is recorded as a cancellation tombstone the mint refuses to cross. The durable
    // row outlives the 20-minute feed entry that tells live consumers about the cancellation, and
    // it names the abandoning account, so no feed row is published: no consumer holds a token for
    // a grant that never existed, and an ownerless feed row would let a retirement naming another
    // account block the grant's real owner for its whole window.
    const cancelled = await tx.execute(sql`
      insert into ${retiredWorkflowMigrations} (grant_id, account_id)
      values (${grantId}, ${input.accountId})
      on conflict (grant_id, account_id) do nothing
      returning grant_id
    `);
    // Only the first cancellation writes its audit row: a retry inserts nothing and adds none.
    if (cancelled.rows.length !== 0)
      await writeAuditEvent(tx, {
        environment: input.environment,
        type: 'ai.kilo.uts.workflow_grant.migration_cancelled',
        classUid: 3002,
        activityId: 2,
        outcome: 'success',
        accountId: input.accountId,
        actor: { kind: 'workload', id: input.revokedByWorkload },
        attributes: { grantIds: [grantId], reason: 'migration_abandoned' },
      });
    return [];
  }
  if (
    grant.accountId !== input.accountId ||
    grant.purpose !== 'git-forge' ||
    grant.requestingWorkload !== 'web'
  )
    return [];
  if (!grant.serverMigration) {
    const provenance = await grantProvenance(tx, grantId, grant.accountId, grant.createdAt);
    // A browser consent is never ended here. A grant with no provenance left could be either: a
    // 200 would tell the backfill it was retired while it can still mint, so it is refused apart.
    if (provenance === 'browser') return [];
    if (provenance === null) return grant.status === 'active' ? { outcome: 'unproven' } : [];
  }
  if (grant.status === 'active') {
    await revokeWorkflowGrant(tx, grantId, grant.accountId);
    await writeAuditEvent(tx, {
      environment: input.environment,
      type: 'ai.kilo.uts.workflow_grant.revoked',
      classUid: 3002,
      activityId: 2,
      outcome: 'success',
      accountId: grant.accountId,
      actor: { kind: 'workload', id: input.revokedByWorkload },
      attributes: { grantIds: [grantId], reason: 'migration_abandoned' },
    });
    return feedEntriesOfTransaction(tx);
  }
  return liveFeedEntries(tx, 'workflow_grant', grantId);
}

export function identityStoreWorkflowGrants(
  store: IdentityStore,
  ports: AuthorityPorts
): WorkflowGrantStore {
  return {
    async create(input) {
      const accountId = await store.drizzle(db => handleAccountId(db, input.handleHash));
      const authority =
        accountId === null ? null : await resolveOrgAuthorityOrNull(ports, accountId, input.orgId);
      return store.transaction(async tx => {
        const admission = await admitWorkflowAuthorizer(tx, input, authority);
        return admission.outcome === 'admitted'
          ? insertWorkflowGrant(tx, input, admission.live, false)
          : admission;
      });
    },
    async migrateGitForgeGrant(input) {
      const authority = await resolveOrgAuthorityOrNull(ports, input.accountId, input.org);
      return store.transaction(tx => migrateGitForgeGrant(tx, input, authority));
    },
    revokeMigratedGitForgeGrant: input =>
      store.transaction(tx => revokeMigratedGitForgeGrant(tx, input)),
    async mint(input) {
      const binding = await store.drizzle(db => workflowGrantBinding(db, input.grantId));
      const authority =
        binding === null
          ? null
          : await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
      return store.transaction<MintWorkflowTokenResult>(async tx => {
        const { workload, scope, purposes, lifetimeSeconds } = input;
        const grantId = input.grantId.toLowerCase();
        if (binding !== null) await lockSubjectShared(tx, binding.accountId);
        const [grant] =
          binding === null
            ? []
            : await tx
                .select({
                  accountId: workflowGrants.accountId,
                  orgId: workflowGrants.orgId,
                  purpose: workflowGrants.purpose,
                  requestingWorkload: workflowGrants.requestingWorkload,
                  scopes: workflowGrants.allowedScopes,
                  ssoConnectionId: workflowGrants.ssoConnectionId,
                  ssoOrganizationId: workflowGrants.ssoOrganizationId,
                  createdAt: workflowGrants.createdAt,
                  grantStatus: workflowGrants.status,
                  accountStatus: accounts.status,
                  notRevoked: subjectNotRevoked(workflowGrants.createdAt),
                  bound: sql<boolean>`${workflowGrants.sourceBound} or ${workSources.grantId} is not null`,
                })
                .from(workflowGrants)
                .innerJoin(accounts, eq(accounts.id, workflowGrants.accountId))
                .leftJoin(workSources, eq(workSources.grantId, workflowGrants.id))
                .where(
                  and(
                    eq(workflowGrants.id, grantId),
                    eq(workflowGrants.accountId, binding.accountId)
                  )
                );
        if (grant?.bound) return { outcome: 'grant_inactive' };
        if (
          !Number.isInteger(lifetimeSeconds) ||
          lifetimeSeconds < 60 ||
          lifetimeSeconds > 300 ||
          !scopeName.test(scope) ||
          !workloadName.test(workload)
        )
          invalidInput();
        // The proof columns postdate some org-bound grants: their consent was admitted under the
        // organization's SSO requirement, but the row stores no proof. Recover it from the
        // creation session once, persist it, and let the same live comparison decide.
        const proof = {
          connection: grant?.ssoConnectionId ?? null,
          organization: grant?.ssoOrganizationId ?? null,
        };
        if (
          grant !== undefined &&
          grant.orgId !== null &&
          (proof.connection === null || proof.organization === null)
        ) {
          const recovered = await creationSessionSsoProof(tx, {
            grantId,
            accountId: grant.accountId,
            createdAt: grant.createdAt,
          });
          if (recovered !== null) {
            await tx
              .update(workflowGrants)
              .set({
                ssoConnectionId: recovered.connection,
                ssoOrganizationId: recovered.organization,
              })
              .where(
                and(
                  eq(workflowGrants.id, grantId),
                  isNull(workflowGrants.ssoConnectionId),
                  isNull(workflowGrants.ssoOrganizationId)
                )
              );
            proof.connection = recovered.connection;
            proof.organization = recovered.organization;
          }
        }
        const outcome =
          grant === undefined
            ? 'grant_inactive'
            : grant.accountStatus !== 'active'
              ? 'account_inactive'
              : grant.grantStatus !== 'active' || !grant.notRevoked
                ? 'grant_inactive'
                : grant.requestingWorkload !== workload
                  ? 'wrong_workload'
                  : !grant.scopes.includes(scope)
                    ? 'scope_not_granted'
                    : !purposes.includes(grant.purpose)
                      ? 'purpose_not_allowed'
                      : grant.orgId !== null &&
                          (!orgAuthorityIsMember(authority) ||
                            !selectedOrgAuthorityIsCurrent(authority, proof) ||
                            !allowsScopes([scope], orgAuthorityRole(authority)))
                        ? 'membership_denied'
                        : 'issued';
        const tokenId = outcome === 'issued' ? crypto.randomUUID() : null;
        await writeAuditEvent(tx, {
          environment: input.environment,
          type:
            tokenId === null
              ? 'ai.kilo.uts.workflow_token.denied'
              : 'ai.kilo.uts.workflow_token.issued',
          classUid: 6003,
          activityId: 1,
          outcome: tokenId === null ? 'denied' : 'success',
          outcomeDetail: outcome === 'issued' ? null : outcome,
          accountId: grant?.accountId ?? null,
          actor: { kind: 'workload', id: workload },
          attributes: {
            grantType: 'workflow_grant',
            grantId,
            purpose: grant?.purpose ?? null,
            scopes: [scope],
            audiences: audiences([scope]),
            org: grant?.orgId ?? null,
            ...(tokenId === null
              ? {}
              : { tokenRefs: [tokenId], tokenLifetimeSeconds: [String(lifetimeSeconds)] }),
          },
        });
        if (outcome !== 'issued') return { outcome };
        if (grant === undefined || tokenId === null)
          throw new Error('Missing issued workflow grant');
        return {
          outcome,
          tokenId,
          grantId,
          subjectId: grant.accountId,
          orgId: grant.orgId,
          purpose: grant.purpose,
        };
      });
    },
    revokeBitbucketWorkspaceAccessToken: input =>
      store.transaction(tx => revokeBitbucketGrant(tx, input, false)),
    revokeBitbucketCodeReview: input =>
      store.transaction(tx => revokeBitbucketGrant(tx, input, true)),
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function workflowGrantAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts
): WorkflowGrantAccess {
  return work =>
    withIdentityStore(connectionString, context, store =>
      work(identityStoreWorkflowGrants(store, ports))
    );
}
