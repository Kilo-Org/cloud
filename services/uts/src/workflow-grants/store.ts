import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  type FactoryWorkflowBinding,
  type SandboxV1Allowlist,
  SANDBOX_V1_SCOPES,
  UTS_FACTORY_WORKFLOW_PURPOSE,
  UTS_FACTORY_WORKFLOW_WORKLOAD,
  UTS_GIT_FORGE_PURPOSE,
  UTS_GIT_FORGE_WORKLOAD,
  deriveFactoryWorkflowGrantId,
  deriveMigratedGitForgeGrantId,
  isCanonicalGitForgeGrantScopeSet,
  type UtsEnvironment,
  type UtsOrgRole,
  bitbucketCodeReviewerSubject,
  UTS_SCOPE_PATTERN,
  UTS_SERVICE_NAME_PATTERN,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { writeAuditEvent } from '../audit/write';
import type { JtiUse } from '../bff/client-auth';
import {
  classifyBrowserSession,
  lockWebSessionForWriteWithAssertion,
} from '../bff/session-queries';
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
  retiredWorkflowMigrations,
  revocations,
  workflowGrants,
  workSources,
} from '../db/schema';
import {
  resolvePersonalDomainSsoMode,
  type PersonalDomainSsoMode,
} from '../grants/personal-domain-sso-mode';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  personalGrantSsoDecision,
  resolvePersonalGrantSso,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { grantFeedExpiry, type FeedEntry } from '../revocation/entries';
import { feedEntriesOfTransaction, liveFeedEntries } from '../revocation/store';
import {
  handleAccountId,
  liveHandleAuthorityTarget,
  workflowGrantBinding,
} from '../sso-authority/prefetch';
import {
  orgMembershipOf,
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type OrgMembership,
} from '../sso-authority/ports';
import { lockSubject } from '../subjects/authority-locks';
import { subjectRevocationFenceSql } from '../subjects/predicates';
import {
  assertAuthorityFence,
  assertMembershipAuthorityFence,
  browserSessionSatisfiesOrgSso,
  membershipAdmits,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  originalConnectionLive,
  preparedHoldSql,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';
import { serviceAccountRevokingTombstone } from '../subjects/service-account';
import { factoryGrantBinding, factoryWorkflowBinding } from './policy';

export type WorkflowGrantInput = {
  environment: UtsEnvironment;
  handleHash: Uint8Array;
  assertion: JtiUse;
  purpose: string;
  requestingWorkload: string;
  /** A canonical scope set: unique and in ascending byte order. */
  scopes: readonly string[];
  orgId: string | null;
  factory?: FactoryWorkflowBinding;
  idempotencyKey?: string;
  sandboxV1EnabledIds?: SandboxV1Allowlist;
};

type WorkflowGrantRefusal = {
  outcome: 'invalid_session' | 'org_denied' | 'assertion_replay' | 'account_held';
};

export type CreateWorkflowGrantResult =
  | { outcome: 'created'; grantId: string }
  | { outcome: 'consent_conflict' }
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
  sandboxV1EnabledIds?: SandboxV1Allowlist;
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

export type VerifyFactoryWorkflowInput = Pick<
  MintWorkflowTokenInput,
  'environment' | 'grantId' | 'sandboxV1EnabledIds'
> & {
  accountId: string;
  orgId: string;
};

type FactoryConsent = Omit<VerifyFactoryWorkflowInput, 'grantId'> & {
  idempotencyKey: string;
  factory: FactoryWorkflowBinding;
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
  verifyFactory(input: VerifyFactoryWorkflowInput): Promise<FactoryWorkflowBinding | null>;
  recoverFactory(input: FactoryConsent): Promise<string | null>;
  revokeFactory(input: FactoryConsent): Promise<FeedEntry[] | null>;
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

export type WorkflowGrantStoreOptions = { personalDomainSsoMode?: PersonalDomainSsoMode };

const MAX_STORED_SCOPES = 64;
const MIN_TOKEN_LIFETIME_SECONDS = 60;

/**
 * PostgreSQL rejects schema-qualified names in `FOR SHARE OF` (SQLSTATE 42601), and Drizzle
 * renders a schema-qualified table there as `"uts"."workflow_grants"`. Alias the table with its
 * own name so the locking clause names the unqualified relation while FROM stays qualified.
 */
const lockedWorkflowGrants = alias(workflowGrants, 'workflow_grants');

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

/** The organization's code reviewer bot a Bitbucket review token names, or null for other scopes. */
function reviewerBotOf(scope: string, orgId: string | null): string | null {
  return orgId !== null &&
    Object.values(BITBUCKET_CODE_REVIEW_SCOPES).some(review => review === scope)
    ? bitbucketCodeReviewerSubject(orgId)
    : null;
}

/**
 * Whether the bot a token will name may still act. The consenting manager's own standing says
 * nothing about it, so the bot is locked and checked as the token's subject, and its prefetched
 * membership is fenced against a change committed since. A product bot can have no mirrored
 * `uts.accounts` row; its tombstones and revocations still refuse it.
 */
async function reviewerBotLive(
  tx: UtsDb,
  bot: string,
  issued: string,
  authorityVersion: number | undefined
): Promise<boolean> {
  await assertMembershipAuthorityFence(tx, bot, authorityVersion);
  const { rows } = await tx.execute<{ live: boolean }>(sql`
    select (not ${serviceAccountRevokingTombstone(bot)}
      and not exists (select 1 from ${accounts} a where a.id = ${bot} and a.status <> 'active')
      and ${subjectRevocationFenceSql(sql`${bot}`, sql`${issued}::timestamptz`)}) as live
  `);
  return rows[0]?.live === true;
}

function audiences(scopes: readonly string[]) {
  return scopes.map(scope => scope.slice(0, scope.indexOf(':')));
}

export async function admitWorkflowAuthorizer(
  tx: UtsDb,
  input: WorkflowGrantInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<{ outcome: 'admitted'; live: WorkflowAuthorizer } | WorkflowGrantRefusal> {
  if (
    !UTS_SERVICE_NAME_PATTERN.test(input.purpose) ||
    !UTS_SERVICE_NAME_PATTERN.test(input.requestingWorkload) ||
    input.scopes.length === 0 ||
    input.scopes.length > MAX_STORED_SCOPES ||
    input.scopes.some(
      (scope, i) => !UTS_SCOPE_PATTERN.test(scope) || (i > 0 && scope <= input.scopes[i - 1])
    )
  )
    invalidInput();

  const { state, proofAccepted } = await lockWebSessionForWriteWithAssertion(
    tx,
    input.handleHash,
    input.assertion
  );
  const admission = classifyBrowserSession(state);
  if (admission === 'held') return { outcome: 'account_held' };
  if (!proofAccepted) return { outcome: 'assertion_replay' };
  if (admission !== 'active' || state === undefined) return { outcome: 'invalid_session' };
  const live = state.session;
  if (input.purpose === UTS_FACTORY_WORKFLOW_PURPOSE) {
    if (!input.idempotencyKey || !factoryWorkflowBinding({ ...input, accountId: live.accountId }))
      return { outcome: 'org_denied' };
  } else if (
    input.factory !== undefined ||
    input.idempotencyKey !== undefined ||
    input.requestingWorkload === UTS_FACTORY_WORKFLOW_WORKLOAD
  ) {
    invalidInput();
  }
  if (input.orgId !== null) await assertAuthorityFence(tx, live.accountId, authority);
  // A session whose original WorkOS connection has been disabled or rotated mints nothing,
  // for personal grants too: `browserSessionSatisfiesOrgSso` below passes open/personal orgs
  // without ever asking whether that connection is still live. Personal grants also check the
  // account's primary-email domain SSO policy honoring `UTS_PERSONAL_DOMAIN_SSO_MODE`.
  const proof = {
    connection: live.ssoConnectionId,
    organization: live.ssoOrganizationId,
  };
  const { orgId, scopes } = input;
  if (orgId === null) {
    const effectivePersonal =
      personal === noPersonalGrantSso && sessionSso !== undefined
        ? { ...personal, sessionSso }
        : personal;
    const decision = personalGrantSsoDecision(effectivePersonal, proof, {
      flow: 'workflow_grant',
      clientKind: 'first_party',
      grantId: live.id,
    });
    if (!decision.ok) {
      return {
        outcome: decision.reason === 'original_connection' ? 'invalid_session' : 'org_denied',
      };
    }
    if (!roleAllowsScopes(scopes, null)) return { outcome: 'org_denied' };
  } else {
    if (!originalConnectionLive(sessionSso, proof)) return { outcome: 'invalid_session' };
    if (
      !orgAuthorityIsMember(authority) ||
      !roleAllowsScopes(scopes, orgAuthorityRole(authority)) ||
      !browserSessionSatisfiesOrgSso(authority, live)
    ) {
      return { outcome: 'org_denied' };
    }
  }
  return { outcome: 'admitted', live };
}

export async function insertWorkflowGrant(
  tx: UtsDb,
  input: WorkflowGrantInput,
  live: WorkflowAuthorizer,
  sourceBound: boolean,
  grantId: string = crypto.randomUUID()
): Promise<{ outcome: 'created'; grantId: string }> {
  const { orgId, scopes } = input;
  await insertWorkflowGrantRow(tx, input, live, sourceBound, grantId);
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

async function insertWorkflowGrantRow(
  tx: UtsDb,
  input: Pick<
    WorkflowGrantInput,
    'purpose' | 'requestingWorkload' | 'scopes' | 'orgId' | 'factory'
  >,
  authorizer: Omit<WorkflowAuthorizer, 'id'>,
  sourceBound: boolean,
  grantId: string
) {
  await tx.execute(sql`
    insert into ${workflowGrants}
      (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id, source_bound, sso_connection_id, sso_organization_id, factory_binding)
    values (${grantId}, ${authorizer.accountId}, ${input.purpose}, ${input.requestingWorkload},
      'kilo-web', ${sql.param(input.scopes)}, ${input.orgId}, ${sourceBound},
      ${authorizer.ssoConnectionId}, ${authorizer.ssoOrganizationId}, ${input.factory ? JSON.stringify(input.factory) : null}::jsonb)
  `);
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
  const org = input.org?.toLowerCase() ?? null;
  if (!isCanonicalGitForgeGrantScopeSet(input.scopes, org)) return { outcome: 'invalid_scopes' };
  const authorizedAt = Date.parse(input.authorizedAt);
  if (!Number.isFinite(authorizedAt) || authorizedAt > Date.now() + AUTHORIZED_AT_CLOCK_SKEW_MS)
    return { outcome: 'invalid_request' };
  const scopes = [...input.scopes].sort();
  const grantId = await deriveMigratedGitForgeGrantId({
    environment: input.environment,
    accountId: input.accountId,
    org,
    scopes,
    idempotencyKey: input.idempotencyKey,
  });
  await lockSubject(tx, input.accountId);
  await assertAuthorityFence(tx, input.accountId, authority);
  // One statement after the subject lock reads the account standing, its revocation cutoff and
  // any prepared authority hold together: the anchor keeps the row when the account is absent, so
  // a prepared hold still answers the retryable refusal below instead of `subject_not_found`.
  const { rows } = await tx.execute<{
    account_status: string | null;
    not_revoked: boolean | null;
    held: boolean;
  }>(sql`
    SELECT ${accounts.status} AS account_status,
      (${subjectRevocationFenceSql(
        sql`${input.accountId}`,
        sql`${input.authorizedAt}::timestamptz`
      )}) AS not_revoked,
      ${preparedHoldSql(input.accountId)} AS held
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
  if (org !== null) {
    const requirement = selectedOrgSsoRequirement(authority);
    if (requirement === 'not_member') return { outcome: 'org_denied' };
    // A backfill never stands in for the SSO sign-in an enforcing organization requires.
    if (requirement === 'required') return { outcome: 'sso_required' };
    role = orgAuthorityRole(authority);
  }
  if (!roleAllowsScopes(scopes, role)) return { outcome: 'org_denied' };
  // A retirement that ran while no grant row existed left this cancellation tombstone: a delayed
  // or replayed mint must never create the grant the backfill already abandoned. The tombstone
  // names the abandoning account as well as the grant, so a cancellation recorded against another
  // account never blocks the grant's real owner. The feed entry expires with its 20-minute window,
  // so the durable table is the answer that outlives it; the feed row still covers a cancellation
  // an older Worker recorded before the table existed.
  const { rows: probes } = await tx.execute<{
    retired: boolean;
    tombstoned: boolean;
    existing_id: string | null;
    existing_account_id: string | null;
    existing_org_id: string | null;
    existing_purpose: string | null;
    existing_requesting_workload: string | null;
    existing_allowed_scopes: string[] | null;
    existing_status: string | null;
    existing_created_at: string | null;
    existing_server_migration: boolean | null;
  }>(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM ${retiredWorkflowMigrations} AS retired
        WHERE retired.grant_id = ${grantId}
          AND retired.account_id = ${input.accountId}
      ) AS retired,
      EXISTS (
        SELECT 1 FROM ${revocations} AS tombstone
        WHERE tombstone.kind = 'workflow_grant'
          AND tombstone.subject_id = ${grantId}
      ) AS tombstoned,
      g.id AS existing_id,
      g.account_id AS existing_account_id,
      g.org_id AS existing_org_id,
      g.purpose AS existing_purpose,
      g.requesting_workload AS existing_requesting_workload,
      g.allowed_scopes::text[] AS existing_allowed_scopes,
      g.status AS existing_status,
      g.created_at::text AS existing_created_at,
      g.server_migration AS existing_server_migration
    FROM (SELECT 1) AS anchor
    LEFT JOIN ${workflowGrants} AS g ON g.id = ${grantId}
  `);
  const probe = probes[0];
  if (probe?.retired === true || probe?.tombstoned === true) {
    return { outcome: 'subject_revoked' };
  }
  if (probe?.existing_id !== null && probe?.existing_id !== undefined) {
    const existing = {
      accountId: probe.existing_account_id ?? '',
      orgId: probe.existing_org_id,
      purpose: probe.existing_purpose ?? '',
      requestingWorkload: probe.existing_requesting_workload ?? '',
      allowedScopes: probe.existing_allowed_scopes ?? [],
      status: probe.existing_status ?? '',
      createdAt: probe.existing_created_at ?? '',
      serverMigration: probe.existing_server_migration === true,
    };
    // A replay of the same backfill step addresses the grant it already minted, with no second
    // grant and no second creation audit. A mismatched or already revoked grant is never
    // resurrected, so the replay learns the grant is gone.
    const matches =
      existing.accountId === input.accountId &&
      existing.orgId === org &&
      existing.purpose === UTS_GIT_FORGE_PURPOSE &&
      existing.requestingWorkload === UTS_GIT_FORGE_WORKLOAD &&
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
    values (${grantId}, ${input.accountId}, ${UTS_GIT_FORGE_PURPOSE}, ${UTS_GIT_FORGE_WORKLOAD},
      'kilo-web', ${sql.param(scopes)}, ${org}, false, true)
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
      purpose: UTS_GIT_FORGE_PURPOSE,
      requestingWorkload: UTS_GIT_FORGE_WORKLOAD,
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
      values ('workflow_grant', ${ended.id}, ${grantFeedExpiry})
      on conflict (kind, subject_id) do nothing
    `);
  }
  return ended;
}

function sameFactoryBinding(
  actual: FactoryWorkflowBinding | null,
  expected: FactoryWorkflowBinding
) {
  return (
    actual !== null &&
    actual.workspaceId === expected.workspaceId &&
    actual.workflowId === expected.workflowId &&
    actual.activationVersion === expected.activationVersion &&
    actual.repository === expected.repository
  );
}

async function factoryConsentRow(tx: UtsDb, grantId: string) {
  const g = workflowGrants;
  const [grant] = await tx
    .select({
      accountId: g.accountId,
      orgId: g.orgId,
      purpose: g.purpose,
      requestingWorkload: g.requestingWorkload,
      scopes: g.allowedScopes,
      factory: g.factoryBinding,
      status: g.status,
      bound: sql<boolean>`${g.sourceBound} or ${workSources.grantId} is not null`,
      serverMigration: g.serverMigration,
      notRevoked: subjectRevocationFenceSql(g.accountId, g.createdAt),
      ssoConnectionId: g.ssoConnectionId,
      ssoOrganizationId: g.ssoOrganizationId,
    })
    .from(g)
    .innerJoin(accounts, eq(accounts.id, g.accountId))
    .leftJoin(workSources, eq(workSources.grantId, g.id))
    .where(eq(g.id, grantId));
  return grant;
}

function matchesFactoryConsent(
  grant: NonNullable<Awaited<ReturnType<typeof factoryConsentRow>>>,
  expected: Pick<FactoryConsent, 'accountId' | 'orgId' | 'factory'>
) {
  return (
    grant.accountId === expected.accountId &&
    grant.orgId === expected.orgId &&
    !grant.bound &&
    !grant.serverMigration &&
    sameFactoryBinding(factoryGrantBinding(grant), expected.factory)
  );
}

async function revokeFactoryConsent(tx: UtsDb, input: FactoryConsent) {
  const grantId = await deriveFactoryWorkflowGrantId(input);
  await lockSubject(tx, input.accountId);
  const grant = await factoryConsentRow(tx, grantId);
  if (grant && !matchesFactoryConsent(grant, input)) return null;
  if (!grant) {
    const [account] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.id, input.accountId));
    if (!account) return null;
    const consent = {
      purpose: UTS_FACTORY_WORKFLOW_PURPOSE,
      requestingWorkload: UTS_FACTORY_WORKFLOW_WORKLOAD,
      scopes: [SANDBOX_V1_SCOPES.use],
      orgId: input.orgId,
      factory: input.factory,
    };
    // An unreachable receipt can race this cancellation. Reserve the id and retire it in the
    // same transaction, so no committed state can mint and later consent cannot resurrect it.
    await insertWorkflowGrantRow(
      tx,
      consent,
      {
        accountId: account.id,
        ssoConnectionId: null,
        ssoOrganizationId: null,
      },
      false,
      grantId
    );
    await writeAuditEvent(tx, {
      environment: input.environment,
      type: 'ai.kilo.uts.workflow_grant.created',
      classUid: 3002,
      activityId: 1,
      outcome: 'success',
      accountId: input.accountId,
      actor: { kind: 'workload', id: 'web' },
      attributes: {
        grantId,
        purpose: consent.purpose,
        org: input.orgId,
        reason: 'consent_cancelled_before_issuance',
      },
    });
  }
  if (!grant || grant.status === 'active') {
    await revokeWorkflowGrant(tx, grantId, input.accountId);
    await writeAuditEvent(tx, {
      environment: input.environment,
      type: 'ai.kilo.uts.workflow_grant.revoked',
      classUid: 3002,
      activityId: 2,
      outcome: 'success',
      accountId: input.accountId,
      actor: { kind: 'workload', id: 'web' },
      attributes: { grantIds: [grantId], org: input.orgId },
    });
  }
  return liveFeedEntries(tx, 'workflow_grant', grantId);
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

type BitbucketRevocation = { environment: UtsEnvironment; grantId: string; organizationId: string };

async function revokeBitbucketGrant(tx: UtsDb, input: BitbucketRevocation, codeReview: boolean) {
  const grantId = input.grantId.toLowerCase();
  const orgId = input.organizationId.toLowerCase();
  const scopes = codeReview
    ? [...Object.values(BITBUCKET_CODE_REVIEW_SCOPES)].sort()
    : [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE];
  const g = workflowGrants;
  const [grant] = await tx
    .select({ accountId: g.accountId, status: g.status })
    .from(g)
    .where(
      and(
        eq(g.id, grantId),
        eq(g.orgId, orgId),
        eq(g.purpose, UTS_GIT_FORGE_PURPOSE),
        eq(g.requestingWorkload, UTS_GIT_FORGE_WORKLOAD),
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
        ...(codeReview ? {} : { requestingWorkload: UTS_GIT_FORGE_WORKLOAD }),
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
    const org = input.org?.toLowerCase() ?? null;
    const derivedScopes = [...input.scopes].sort();
    if (!isCanonicalGitForgeGrantScopeSet(derivedScopes, org)) return [];
    grantId = await deriveMigratedGitForgeGrantId({
      environment: input.environment,
      accountId: input.accountId,
      org,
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
    grant.purpose !== UTS_GIT_FORGE_PURPOSE ||
    grant.requestingWorkload !== UTS_GIT_FORGE_WORKLOAD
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
  ports: AuthorityPorts,
  options: WorkflowGrantStoreOptions = {}
): WorkflowGrantStore {
  const personalMode = resolvePersonalDomainSsoMode(options.personalDomainSsoMode);
  return {
    async create(input) {
      const target = await store.drizzle(db => liveHandleAuthorityTarget(db, input.handleHash));
      const accountId =
        target?.accountId ?? (await store.drizzle(db => handleAccountId(db, input.handleHash)));
      let resolvedAuthority: OrgAuthorityAnswer | null = null;
      let resolvedSessionSso: OrgAuthority | null | undefined = undefined;
      let resolvedPersonal: PersonalGrantSso = noPersonalGrantSso;
      if (input.orgId === null) {
        resolvedPersonal = await resolvePersonalGrantSso(
          ports,
          target === null
            ? null
            : {
                accountId: target.accountId,
                orgId: null,
                ssoConnectionId: target.connection,
                primaryEmail: target.primaryEmail ?? null,
              },
          personalMode
        );
        resolvedSessionSso = target === null ? undefined : resolvedPersonal.sessionSso;
      } else {
        const authority =
          accountId === null ? null : resolveOrgAuthorityOrNull(ports, accountId, input.orgId);
        const sessionSso: Promise<OrgAuthority> | null | undefined =
          target === null
            ? undefined
            : target.connection === null
              ? null
              : ssoAuthorityForConnection(ports.sso, target.connection);
        [resolvedAuthority, resolvedSessionSso] = await Promise.all([authority, sessionSso]);
      }
      return store.transaction(async tx => {
        const admission = await admitWorkflowAuthorizer(
          tx,
          input,
          resolvedAuthority,
          resolvedSessionSso,
          resolvedPersonal
        );
        if (admission.outcome !== 'admitted') return admission;
        const { live } = admission;
        if (!input.idempotencyKey) return insertWorkflowGrant(tx, input, live, false);
        const factory = factoryWorkflowBinding({ ...input, accountId: live.accountId });
        if (factory === null || input.orgId === null) return { outcome: 'org_denied' };
        const grantId = await deriveFactoryWorkflowGrantId({
          ...input,
          accountId: live.accountId,
          idempotencyKey: input.idempotencyKey,
        });
        const grant = await factoryConsentRow(tx, grantId);
        if (!grant) return insertWorkflowGrant(tx, { ...input, factory }, live, false, grantId);
        if (
          grant.status !== 'active' ||
          !grant.notRevoked ||
          !matchesFactoryConsent(grant, {
            accountId: live.accountId,
            orgId: input.orgId,
            factory,
          }) ||
          grant.ssoConnectionId !== live.ssoConnectionId ||
          grant.ssoOrganizationId !== live.ssoOrganizationId
        )
          return { outcome: 'consent_conflict' };
        return { outcome: 'created', grantId };
      });
    },
    async migrateGitForgeGrant(input) {
      const org = input.org?.toLowerCase() ?? null;
      const authority = await resolveOrgAuthorityOrNull(ports, input.accountId, org);
      return store.transaction(tx => migrateGitForgeGrant(tx, { ...input, org }, authority));
    },
    revokeMigratedGitForgeGrant: input =>
      store.transaction(tx => revokeMigratedGitForgeGrant(tx, input)),
    verifyFactory,
    async recoverFactory(input) {
      const grantId = await deriveFactoryWorkflowGrantId(input);
      const factory = await verifyFactory({ ...input, grantId });
      return sameFactoryBinding(factory, input.factory) ? grantId : null;
    },
    revokeFactory: input =>
      input.environment !== 'development'
        ? Promise.resolve(null)
        : store.transaction(tx => revokeFactoryConsent(tx, input)),
    async mint(input) {
      const { workload, scope, lifetimeSeconds } = input;
      const grantId = input.grantId.toLowerCase();
      if (
        !Number.isInteger(lifetimeSeconds) ||
        lifetimeSeconds < MIN_TOKEN_LIFETIME_SECONDS ||
        lifetimeSeconds > UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS ||
        !UTS_SCOPE_PATTERN.test(scope) ||
        !UTS_SERVICE_NAME_PATTERN.test(workload)
      )
        invalidInput();
      return withGrant<MintWorkflowTokenResult>(input, async (tx, grant, refusal) => {
        if (grant?.bound) return { outcome: 'grant_inactive' };
        const tokenId = refusal === null ? crypto.randomUUID() : null;
        const subjectId =
          grant === undefined ? null : (reviewerBotOf(scope, grant.orgId) ?? grant.accountId);
        await writeAuditEvent(tx, {
          environment: input.environment,
          type:
            tokenId === null
              ? 'ai.kilo.uts.workflow_token.denied'
              : 'ai.kilo.uts.workflow_token.issued',
          classUid: 6003,
          activityId: 1,
          outcome: tokenId === null ? 'denied' : 'success',
          outcomeDetail: refusal,
          // An issued token is audited under the subject it names; a refusal under the consenter.
          accountId: tokenId === null ? (grant?.accountId ?? null) : subjectId,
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
        if (refusal !== null) return { outcome: refusal };
        if (grant === undefined || subjectId === null || tokenId === null)
          throw new Error('Missing issued workflow grant');
        return {
          outcome: 'issued',
          tokenId,
          grantId,
          subjectId,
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

  function verifyFactory(input: VerifyFactoryWorkflowInput) {
    return withGrant(
      {
        ...input,
        workload: UTS_FACTORY_WORKFLOW_WORKLOAD,
        scope: SANDBOX_V1_SCOPES.use,
        purposes: [UTS_FACTORY_WORKFLOW_PURPOSE],
        expected: { accountId: input.accountId, orgId: input.orgId.toLowerCase() },
      },
      async (_tx, _grant, refusal, factory) => (refusal === null ? factory : null)
    );
  }

  async function withGrant<T>(
    input: Omit<MintWorkflowTokenInput, 'lifetimeSeconds'> & {
      expected?: { accountId: string; orgId: string };
    },
    complete: (
      tx: UtsDb,
      grant:
        | { accountId: string; orgId: string | null; purpose: string; bound: boolean }
        | undefined,
      refusal: Exclude<MintWorkflowTokenResult['outcome'], 'issued'> | null,
      factory: FactoryWorkflowBinding | null
    ) => Promise<T>
  ): Promise<T> {
    const binding = await store.drizzle(db => workflowGrantBinding(db, input.grantId));
    if (
      input.expected &&
      (binding?.accountId !== input.expected.accountId || binding.orgId !== input.expected.orgId)
    ) {
      return store.transaction(tx => complete(tx, undefined, 'grant_inactive', null));
    }
    let authority: OrgAuthorityAnswer | null = null;
    let sessionSso: OrgAuthority | null | undefined = undefined;
    let personal: PersonalGrantSso = noPersonalGrantSso;
    const bot = reviewerBotOf(input.scope, binding?.orgId ?? null);
    let botMembership: OrgMembership | null = null;
    if (binding !== null) {
      if (binding.orgId === null) {
        personal = await resolvePersonalGrantSso(ports, binding, personalMode);
        sessionSso = personal.sessionSso;
      } else {
        const connection = binding.ssoConnectionId ?? null;
        [authority, sessionSso, botMembership] = await Promise.all([
          resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId),
          connection === null
            ? Promise.resolve(null)
            : ssoAuthorityForConnection(ports.sso, connection),
          bot === null ? Promise.resolve(null) : orgMembershipOf(ports.orgs, bot, binding.orgId),
        ]);
      }
    }
    return store.transaction(async tx => {
      const { workload, scope, purposes } = input;
      const grantId = input.grantId.toLowerCase();
      if (binding !== null) await assertAuthorityFence(tx, binding.accountId, authority);
      const [grant] =
        binding === null
          ? []
          : await tx
              .select({
                accountId: lockedWorkflowGrants.accountId,
                orgId: lockedWorkflowGrants.orgId,
                purpose: lockedWorkflowGrants.purpose,
                requestingWorkload: lockedWorkflowGrants.requestingWorkload,
                scopes: lockedWorkflowGrants.allowedScopes,
                factory: lockedWorkflowGrants.factoryBinding,
                serverMigration: lockedWorkflowGrants.serverMigration,
                ssoConnectionId: lockedWorkflowGrants.ssoConnectionId,
                ssoOrganizationId: lockedWorkflowGrants.ssoOrganizationId,
                grantStatus: lockedWorkflowGrants.status,
                createdAt: lockedWorkflowGrants.createdAt,
                accountStatus: accounts.status,
                notRevoked: subjectRevocationFenceSql(
                  lockedWorkflowGrants.accountId,
                  lockedWorkflowGrants.createdAt
                ),
                bound: sql<boolean>`${lockedWorkflowGrants.sourceBound} or ${workSources.grantId} is not null`,
              })
              .from(lockedWorkflowGrants)
              .innerJoin(accounts, eq(accounts.id, lockedWorkflowGrants.accountId))
              .leftJoin(workSources, eq(workSources.grantId, lockedWorkflowGrants.id))
              .where(
                and(
                  eq(lockedWorkflowGrants.id, grantId),
                  eq(lockedWorkflowGrants.accountId, binding.accountId)
                )
              )
              .for('share', { of: lockedWorkflowGrants });
      const deny = (reason: Exclude<MintWorkflowTokenResult['outcome'], 'issued'>) =>
        complete(tx, grant, reason, null);
      if (!grant || grant.bound || grant.orgId !== binding?.orgId) return deny('grant_inactive');
      if (grant.accountStatus !== 'active') return deny('account_inactive');
      if (grant.grantStatus !== 'active' || !grant.notRevoked) return deny('grant_inactive');
      if (grant.requestingWorkload !== workload) return deny('wrong_workload');
      if (!grant.scopes.includes(scope)) return deny('scope_not_granted');
      if (!purposes.includes(grant.purpose)) return deny('purpose_not_allowed');
      let factory: FactoryWorkflowBinding | null = null;
      if (
        grant.purpose === UTS_FACTORY_WORKFLOW_PURPOSE ||
        workload === UTS_FACTORY_WORKFLOW_WORKLOAD
      ) {
        factory = factoryWorkflowBinding({
          ...grant,
          environment: input.environment,
          sandboxV1EnabledIds: input.sandboxV1EnabledIds,
        });
        if (!factory || grant.serverMigration) return deny('grant_inactive');
      }
      const sso = { connection: grant.ssoConnectionId, organization: grant.ssoOrganizationId };
      if (
        grant.orgId !== null &&
        (!orgAuthorityIsMember(authority) ||
          !selectedOrgAuthorityIsCurrent(authority, sso) ||
          !roleAllowsScopes([scope], orgAuthorityRole(authority)))
      )
        return deny('membership_denied');
      if (grant.orgId === null) {
        if (
          !personalGrantSsoAllows(personal, sso, {
            flow: 'workflow_grant',
            clientKind: 'first_party',
            grantId,
          })
        ) {
          return deny('grant_inactive');
        }
      } else if (!originalConnectionLive(sessionSso, sso)) {
        return deny('grant_inactive');
      }
      if (bot !== null) {
        // Web's removal event can arrive after the removal, so its live answer decides, and the
        // version fence below refuses an answer read before an event UTS already applied.
        if (!membershipAdmits(botMembership)) return deny('membership_denied');
        const version = botMembership?.kind === 'ok' ? botMembership.authorityVersion : undefined;
        if (!(await reviewerBotLive(tx, bot, grant.createdAt, version)))
          return deny('account_inactive');
      }
      return complete(tx, grant, null, factory);
    });
  }
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function workflowGrantAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  options: WorkflowGrantStoreOptions = {}
): WorkflowGrantAccess {
  return work =>
    withIdentityStore(connectionString, context, store =>
      work(identityStoreWorkflowGrants(store, ports, options))
    );
}
