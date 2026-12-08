import {
  UTS_GIT_FORGE_GRANT_SCOPES,
  UTS_WORKFLOW_GRANT_MAX_SCOPES,
  type UtsEnvironment,
  type UtsOrgRole,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { JtiUse } from '../bff/client-auth';
import {
  IdentityStoreError,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import {
  accounts,
  browserSessions,
  dpopProofs,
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
import { lockSubject } from '../subjects/authority-locks';
import {
  browserSessionSatisfiesOrgSso,
  orgAuthorityIsMember,
  orgAuthorityRole,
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

export type CreateWorkflowGrantResult =
  | { outcome: 'created'; grantId: string }
  | { outcome: 'invalid_session' | 'org_denied' | 'assertion_replay' };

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
  migratedByWorkload: string;
};

export type MigrateGitForgeGrantResult =
  | { outcome: 'created'; grantId: string }
  | { outcome: 'invalid_scopes' | 'subject_not_found' | 'org_denied' | 'sso_required' };

export type WorkflowGrantStore = {
  create(input: WorkflowGrantInput): Promise<CreateWorkflowGrantResult>;
  /** The audited server-side migration mint of one pre-existing `git-forge` connection. */
  migrateGitForgeGrant(input: MigrateGitForgeGrantInput): Promise<MigrateGitForgeGrantResult>;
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

function subjectNotRevoked(
  issuedAt: typeof browserSessions.handleIssuedAt | typeof workflowGrants.createdAt
) {
  return sql<boolean>`(${accounts.revokedBefore} >= ${issuedAt}) is not true
    and not exists (select 1 from ${revocations}
      where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${accounts.id}
        and ${revocations.revokedBefore} >= ${issuedAt})`;
}

export async function readWorkflowAuthorizer(tx: UtsDb, handleHash: Uint8Array) {
  const [live] = await tx
    .select({
      id: browserSessions.id,
      accountId: browserSessions.accountId,
      amr: browserSessions.handleAmr,
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(
      and(
        eq(
          browserSessions.handleHash,
          Buffer.from(handleHash.buffer, handleHash.byteOffset, handleHash.byteLength)
        ),
        eq(browserSessions.status, 'active'),
        eq(accounts.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`),
        subjectNotRevoked(browserSessions.handleIssuedAt)
      )
    );
  return live;
}

export async function createWorkflowGrant(
  tx: UtsDb,
  input: WorkflowGrantInput,
  sourceBound: boolean,
  authority: OrgAuthorityAnswer | null
): Promise<CreateWorkflowGrantResult> {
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

  const [accepted] = await tx
    .insert(dpopProofs)
    .values({
      jkt: Buffer.from(
        input.assertion.jkt.buffer,
        input.assertion.jkt.byteOffset,
        input.assertion.jkt.byteLength
      ),
      jti: input.assertion.jti,
      expiresAt: input.assertion.expiresAt.toISOString(),
    })
    .onConflictDoNothing()
    .returning({ jti: dpopProofs.jti });
  if (accepted === undefined) return { outcome: 'assertion_replay' };
  const candidate = await readWorkflowAuthorizer(tx, input.handleHash);
  if (candidate === undefined) return { outcome: 'invalid_session' };
  await lockSubject(tx, candidate.accountId);
  const live = await readWorkflowAuthorizer(tx, input.handleHash);
  if (live === undefined) return { outcome: 'invalid_session' };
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
  const grantId = crypto.randomUUID();
  await tx.execute(sql`
    insert into ${workflowGrants}
      (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id, source_bound)
    values (${grantId}, ${live.accountId}, ${input.purpose}, ${input.requestingWorkload},
      'kilo-web', ${sql.param(scopes)}, ${orgId}, ${sourceBound})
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
 * verified STS workload (`web` in production), never a browser session: only the closed
 * `git-forge` scope set is mintable, and only for a subject the organization still admits.
 */
export async function migrateGitForgeGrant(
  tx: UtsDb,
  input: MigrateGitForgeGrantInput,
  authority: OrgAuthorityAnswer | null
): Promise<MigrateGitForgeGrantResult> {
  const scopes = [...input.scopes].sort();
  if (
    scopes.length === 0 ||
    scopes.length > UTS_WORKFLOW_GRANT_MAX_SCOPES ||
    new Set(scopes).size !== scopes.length ||
    scopes.some(scope => !UTS_GIT_FORGE_GRANT_SCOPES.includes(scope))
  ) {
    return { outcome: 'invalid_scopes' };
  }
  await lockSubject(tx, input.accountId);
  const [subject] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, input.accountId));
  if (subject?.status !== 'active') return { outcome: 'subject_not_found' };
  let role: UtsOrgRole | null = null;
  if (input.org !== null) {
    const requirement = selectedOrgSsoRequirement(authority);
    if (requirement === 'not_member') return { outcome: 'org_denied' };
    // A backfill never stands in for the SSO sign-in an enforcing organization requires.
    if (requirement === 'required') return { outcome: 'sso_required' };
    role = orgAuthorityRole(authority);
  }
  if (!allowsScopes(scopes, role)) return { outcome: 'org_denied' };
  const grantId = crypto.randomUUID();
  await tx.execute(sql`
    insert into ${workflowGrants}
      (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id, source_bound)
    values (${grantId}, ${input.accountId}, 'git-forge', 'web',
      'kilo-web', ${sql.param(scopes)}, ${input.org}, false)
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

export function identityStoreWorkflowGrants(
  store: IdentityStore,
  ports: AuthorityPorts
): WorkflowGrantStore {
  return {
    async create(input) {
      const accountId = await store.drizzle(db => handleAccountId(db, input.handleHash));
      const authority =
        accountId === null ? null : await resolveOrgAuthorityOrNull(ports, accountId, input.orgId);
      return store.transaction(tx => createWorkflowGrant(tx, input, false, authority));
    },
    async migrateGitForgeGrant(input) {
      const authority = await resolveOrgAuthorityOrNull(ports, input.accountId, input.org);
      return store.transaction(tx => migrateGitForgeGrant(tx, input, authority));
    },
    async mint(input) {
      const binding = await store.drizzle(db => workflowGrantBinding(db, input.grantId));
      const authority =
        binding === null
          ? null
          : await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
      return store.transaction<MintWorkflowTokenResult>(async tx => {
        const { workload, scope, purposes, lifetimeSeconds } = input;
        const grantId = input.grantId.toLowerCase();
        const [grant] = await tx
          .select({
            accountId: workflowGrants.accountId,
            orgId: workflowGrants.orgId,
            purpose: workflowGrants.purpose,
            requestingWorkload: workflowGrants.requestingWorkload,
            scopes: workflowGrants.allowedScopes,
            grantStatus: workflowGrants.status,
            accountStatus: accounts.status,
            notRevoked: subjectNotRevoked(workflowGrants.createdAt),
            bound: sql<boolean>`${workflowGrants.sourceBound} or ${workSources.grantId} is not null`,
          })
          .from(workflowGrants)
          .innerJoin(accounts, eq(accounts.id, workflowGrants.accountId))
          .leftJoin(workSources, eq(workSources.grantId, workflowGrants.id))
          .where(eq(workflowGrants.id, grantId));
        if (grant?.bound) return { outcome: 'grant_inactive' };
        if (
          !Number.isInteger(lifetimeSeconds) ||
          lifetimeSeconds < 60 ||
          lifetimeSeconds > 300 ||
          !scopeName.test(scope) ||
          !workloadName.test(workload)
        )
          invalidInput();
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
