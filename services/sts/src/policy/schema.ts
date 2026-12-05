import {
  AudienceSchema,
  CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS,
  CLOUDFLARE_DEPLOY_MIN_TTL_SECONDS,
  DB_MIGRATION_LEASE_DEFAULT_TTL_SECONDS,
  DB_MIGRATION_LEASE_MAX_TTL_SECONDS,
  DB_MIGRATION_LEASE_MIN_TTL_SECONDS,
  DbMigrationLeaseTargetSchema,
  GithubAppPermissionMapSchema,
  GithubRepositoryNameSchema,
  LEASE_GRANT_MAX_TTL_SECONDS,
  LEASE_MIN_TTL_SECONDS,
  LeaseGrantSchema,
  MIGRATION_RUN_GRANT,
  STS_RESERVED_SCOPES,
  STS_SCOPE_REGISTRY,
  ScopeSchema,
  SecretNameSchema,
  StsEnvironmentSchema,
  WorkloadNameSchema,
  type LeaseGrant,
  type StsEnvironment,
  isRegisteredStsScope,
  scopeAudience,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import {
  CLOUDFLARE_ACCOUNT_SHARED_ACROSS_ENVIRONMENTS,
  CLOUDFLARE_DEPLOY_PINS,
  type CloudflareDeployPins,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  GITHUB_APP_INSTALLATIONS,
  MINTING_FOLDER,
  MINTING_SECRET_NAMES,
} from '../constants';

const SlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const StableIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const NumericIdSchema = z.string().regex(/^[0-9]{1,20}$/);
const RefSchema = z.string().regex(/^refs\/[A-Za-z0-9._/-]{1,200}$/);
/** GitHub's own limits: an owner name of up to 39 characters, a repository name of up to 100. */
const GithubRepositorySchema = GithubRepositoryNameSchema;
/** Plain names only, so the token's `sub` carries the name as written, with nothing escaped. */
const GithubEnvironmentSchema = z.string().regex(/^[A-Za-z0-9._-]{1,255}$/);
/**
 * At most 512 characters: the delivery row records a verified token's `job_workflow_ref`, which
 * equals one of these, as one audit attribute, and an attribute string holds at most 512.
 */
export const JobWorkflowRefSchema = z
  .string()
  .max(512)
  .regex(
    /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/\.github\/workflows\/[A-Za-z0-9._-]{1,200}\.ya?ml@refs\/[A-Za-z0-9._/-]{1,200}$/
  );

/**
 * The events a GitHub policy may accept, an allowlist (kilocode CI design 3.1). Every event a fork
 * author can start (`pull_request`, `pull_request_target`, `issues`, `issue_comment`,
 * `pull_request_review`, `discussion`, `merge_group` and the rest) is refused, with one pinned
 * exception: `issue_comment` is listed by `ci-meta-janitor-approve` alone
 * (`CI_META_JANITOR_BUNDLE_EXCEPTION`), which a comment from `kilo-code-bot[bot]` starts and which
 * `githubProblems` admits only for that whole policy. `workflow_run` runs with the base
 * repository's privileges after a run that a pull request, even a fork's, may have started, and its
 * token names the default branch whatever that run was, so a policy that accepts it accepts nothing
 * else and grants no production.
 */
export const GITHUB_EVENTS = [
  'push',
  'schedule',
  'workflow_dispatch',
  'workflow_run',
  'issue_comment',
] as const;
const GithubEventListSchema = z.array(z.enum(GITHUB_EVENTS)).min(1).max(GITHUB_EVENTS.length);

/** A production GitHub policy accepts only jobs that run on this ref (design 4.2). */
export const GITHUB_PRODUCTION_REF = 'refs/heads/main';

/**
 * The production GitHub policies that may accept a ref other than `GITHUB_PRODUCTION_REF`, each
 * pinned to the whole policy: its workload, repository and ids, GitHub environment, one ref, one
 * workflow file at that ref, events, and exactly its secrets, with no token, dynamic or
 * environment grant. A policy that differs in any field is refused like any other production
 * policy off `main`. Today it holds one entry:
 *
 * - `ci-kilocode-app-key-v2` (manager ruling M76, the pattern of M62's v2 publish rule): the
 *   `progress-commit` job of kilocode's `kilo-v2.yml` on `v2`, which opens the progress-map pull
 *   request with the Kilo Maintainer app. The job runs only on a push to `v2`; the `automation`
 *   environment admits deployments from `main` and `v2` alone.
 */
export const GITHUB_PRODUCTION_REF_EXCEPTIONS = [
  {
    workload: 'ci-kilocode-app-key-v2',
    repository: 'Kilo-Org/kilocode',
    repositoryId: '946087422',
    repositoryOwnerId: '201822503',
    environment: 'automation',
    refs: ['refs/heads/v2'],
    jobWorkflowRefs: ['Kilo-Org/kilocode/.github/workflows/kilo-v2.yml@refs/heads/v2'],
    events: ['push'],
    environments: ['production'],
    secrets: ['KILOCODE_MAINTAINER_APP_KEY'],
  },
] as const;

/** Equal lists in the same order; the exception pins each list exactly as written. */
function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** The bundle folder of a GitHub policy is `/ci/<workload>`, so its name starts with this. */
export const GITHUB_WORKLOAD_PREFIX = 'ci-';

export const WorkerBindingIdentitySchema = z.strictObject({
  kind: z.literal('worker-binding'),
});

/**
 * Fly machine tokens (https://fly.io/docs/security/openid-connect/). The org slug picks the issuer;
 * the stable `org_id` and `app_id` claims bind the identity, so a renamed or recreated app with
 * the same name is refused.
 */
export const FlyIdentitySchema = z.strictObject({
  kind: z.literal('fly-oidc'),
  org: SlugSchema,
  orgId: StableIdSchema,
  app: SlugSchema,
  appId: StableIdSchema,
});

/**
 * GitHub Actions job tokens (https://docs.github.com/en/actions/reference/security/oidc). The
 * repository and owner ids bind the identity; `repository` (`<owner>/<name>`) builds the exact
 * immutable-format subject the token must carry. `environment` is the one GitHub environment the
 * policy trusts, required for production and for any token grant. `jobWorkflowRefs` lists every
 * workflow file whose jobs may use the policy, each with its ref; a called reusable workflow is its
 * own entry, because its jobs carry its own `job_workflow_ref`.
 */
export const GithubIdentitySchema = z.strictObject({
  kind: z.literal('github-oidc'),
  repository: GithubRepositorySchema,
  repositoryId: NumericIdSchema,
  repositoryOwnerId: NumericIdSchema,
  environment: GithubEnvironmentSchema.optional(),
  refs: z.array(RefSchema).min(1).max(32).default([GITHUB_PRODUCTION_REF]),
  jobWorkflowRefs: z.array(JobWorkflowRefSchema).min(1).max(32),
  events: GithubEventListSchema,
  /** Require the listed workflow to run directly, not as or through a reusable workflow. */
  directWorkflow: z.literal(true).optional(),
  /**
   * The top-level workflows whose runs may call a listed `jobWorkflowRefs` entry: the token's
   * `workflow_ref` must equal one of them. For a directly dispatched workflow the two are the
   * same file. Absent: any caller on a listed ref may use the policy.
   */
  callerWorkflowRefs: z.array(JobWorkflowRefSchema).min(1).max(32).optional(),
  /** Replaces `events` for the named entries in `jobWorkflowRefs`. */
  jobWorkflowEvents: z.record(JobWorkflowRefSchema, GithubEventListSchema).optional(),
  /** Accept GitHub's default (name-only) subject too; see `GITHUB_LEGACY_SUBJECT_REPOSITORY`. */
  legacySubject: z.literal(true).optional(),
  repoContextRef: z.strictObject({ callerWorkflowRef: JobWorkflowRefSchema }).optional(),
});

export type GithubIdentity = z.infer<typeof GithubIdentitySchema>;

/**
 * The one repository whose policies may set `legacySubject` (decision 2026-11-27): Kilo-Org/kilocode.
 * Its tokens still carry the default subject `repo:Kilo-Org/kilocode:environment:<env>`, so STS
 * accepts that form for it; the token's `repository_id` and `repository_owner_id` claims must still
 * equal these ids, and every other binding still applies, so a renamed or recreated repository with
 * the same name is refused.
 *
 * WHY: npm/cli#9969 (open): npm trusted publishing fails with "package not found" for repositories
 * using use_immutable_subject, so kilocode cannot turn it on without breaking npm releases; Azure
 * signing (its federated credential matches `sub`) also needs a new trust entry before the switch.
 *
 * HOW TO UPGRADE: when npm fixes #9969 -> add the Azure federated credential for
 * `repo:Kilo-Org@201822503/kilocode@946087422:ref:refs/heads/main` -> turn on use_immutable_subject
 * for kilocode -> prove oidc_check on main and v2 -> delete this exception (this constant, the
 * `legacySubject` field and its loader check, `githubLegacySubject`, and the flag in the eight
 * `ci-kilocode-*` policies).
 */
export const GITHUB_LEGACY_SUBJECT_REPOSITORY = {
  repository: 'Kilo-Org/kilocode',
  repositoryId: '946087422',
  repositoryOwnerId: '201822503',
} as const;

// Desktop's existing immutable [repo, context, ref] template is also used by AWS federation.
const GITHUB_REPO_CONTEXT_REF_REPOSITORY = {
  repository: 'Kilo-Org/kilo-desktop',
  repositoryId: '1428884203',
  repositoryOwnerId: '201822503',
} as const;

/**
 * The `sub` a token for this identity must carry: GitHub's immutable format, which names the owner
 * and repository ids next to the names. A job with an environment carries the environment form; any
 * other job carries the ref form for its `ref` claim.
 */
export function githubSubject(identity: GithubIdentity, ref: string): string {
  const [owner, name] = identity.repository.split('/');
  const repository = `repo:${owner}@${identity.repositoryOwnerId}/${name}@${identity.repositoryId}`;
  return identity.environment === undefined
    ? `${repository}:ref:${ref}`
    : `${repository}:environment:${identity.environment}`;
}

/** GitHub's default subject for a `legacySubject` policy: the immutable form without the ids. */
export function githubLegacySubject(identity: GithubIdentity, ref: string): string {
  const repository = `repo:${identity.repository}`;
  return identity.environment === undefined
    ? `${repository}:ref:${ref}`
    : `${repository}:environment:${identity.environment}`;
}

/**
 * The manager folder a policy's own secrets live in (design 4.2), under the root folder the
 * refresher reads; `/shared` is the fallback for every policy.
 */
export function bundleFolder(policy: Policy): { root: '/ci' | '/workloads'; path: string } {
  const root = policy.identity.kind === 'github-oidc' ? '/ci' : '/workloads';
  return { root, path: `${root}/${policy.workload}` };
}

/**
 * The Vercel environments a policy may list. `development` is not one: its tokens come from a
 * person's `vercel env pull` or `vercel dev`, not from a deployment. Any other `environment` claim
 * is a custom environment's slug, listed by its id.
 */
const VERCEL_STANDARD_ENVIRONMENTS = ['production', 'preview'] as const;

const VercelEnvironmentSchema = z.union([
  z.enum(VERCEL_STANDARD_ENVIRONMENTS),
  z.strictObject({ customEnvironmentId: StableIdSchema }),
]);

export type VercelEnvironment = z.infer<typeof VercelEnvironmentSchema>;

export const VERCEL_ISSUER_PREFIX = 'https://oidc.vercel.com/';

/**
 * Vercel function tokens after the custom-audience exchange (https://vercel.com/docs/oidc/reference).
 * The issuer is the team slug form `https://oidc.vercel.com/<teamSlug>`, the form the proof run
 * recorded on exchanged function tokens; the team id form is refused. The stable `owner_id`,
 * `project_id` and `environment` (or `custom_environment_id`) claims bind the identity;
 * `projectName` is for people reading the policy and never authorizes.
 */
export const VercelIdentitySchema = z.strictObject({
  kind: z.literal('vercel-oidc'),
  teamSlug: SlugSchema,
  teamId: z.string().regex(/^team_[A-Za-z0-9]{1,64}$/),
  projectId: z.string().regex(/^prj_[A-Za-z0-9]{1,64}$/),
  projectName: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/),
  environments: z.array(VercelEnvironmentSchema).min(1).max(32),
});

/** Selects the STS instance, not the grants a Vercel deployment may use. */
export function vercelStsEnvironments(environment: VercelEnvironment): readonly StsEnvironment[] {
  return environment === 'production' ? ['production'] : ['staging'];
}

export function vercelEnvironmentKey(environment: VercelEnvironment): string {
  return typeof environment === 'string'
    ? environment
    : `custom:${environment.customEnvironmentId}`;
}

export const PolicyIdentitySchema = z.discriminatedUnion('kind', [
  WorkerBindingIdentitySchema,
  FlyIdentitySchema,
  GithubIdentitySchema,
  VercelIdentitySchema,
]);

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

/**
 * D53/M112 (manager ruling M112, 2026-11-27, extending Igor's D53): the Kilo-Org/cloud workflow
 * files whose secret-bundle policies may accept `workflow_run`, alone or with `schedule` and
 * `workflow_dispatch`, and grant production. D53 admits those triggers for trigger-only and
 * deploy-grant policies; these three jobs already receive the same values as stored GitHub secrets
 * on the same triggers, run main's workflow code in a GitHub environment that admits main alone,
 * and read no input from the upstream run beyond what their own guards check. A policy uses the
 * carve-out only when it is a Kilo-Org/cloud policy (ids below) on `refs/heads/main`, binds a
 * GitHub environment, names exactly one of these files, accepts no event beyond the three, holds
 * at least one secret, and grants no token, dynamic grant or environment grant. Removing a file
 * here makes its policy fail to load.
 */
export const D53_M112_CI_BUNDLE_CARVE_OUT = {
  repository: 'Kilo-Org/cloud',
  repositoryId: '1145038391',
  repositoryOwnerId: '201822503',
  jobWorkflowRefs: [
    'Kilo-Org/cloud/.github/workflows/stage-vercel-deployment.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/promote-vercel-deployment.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/cloud-agent-sentry-sourcemaps.yml@refs/heads/main',
  ],
} as const;

const CARVE_OUT_EVENTS: readonly string[] = ['workflow_run', 'schedule', 'workflow_dispatch'];

/** True for a secret-bundle policy inside `D53_M112_CI_BUNDLE_CARVE_OUT`. */
function usesCiBundleCarveOut(policy: Policy, identity: GithubIdentity): boolean {
  const carveOut = D53_M112_CI_BUNDLE_CARVE_OUT;
  const files: readonly string[] = carveOut.jobWorkflowRefs;
  return (
    identity.repository === carveOut.repository &&
    identity.repositoryId === carveOut.repositoryId &&
    identity.repositoryOwnerId === carveOut.repositoryOwnerId &&
    identity.environment !== undefined &&
    identity.refs.length === 1 &&
    identity.refs[0] === GITHUB_PRODUCTION_REF &&
    identity.jobWorkflowRefs.length === 1 &&
    files.includes(identity.jobWorkflowRefs[0] ?? '') &&
    identity.events.every(event => CARVE_OUT_EVENTS.includes(event)) &&
    policy.secrets.length > 0 &&
    policy.audiences.length === 0 &&
    policy.scopes.length === 0 &&
    policy.dynamic.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0
  );
}

/** Exact comparison of a policy's one `github-app-token` grant against a pinned exception. */
function matchesPinnedGithubAppGrant(
  policy: Policy,
  expected: {
    installation: GithubAppInstallationName;
    repositories: readonly string[];
    permissions: Readonly<Record<string, 'read' | 'write'>>;
  }
): boolean {
  if (policy.dynamic.length !== 1) return false;
  const entry = githubAppTokenGrant(policy);
  if (entry === undefined) return false;
  if (entry.installation !== expected.installation) return false;
  if (!sameList(entry.repositories, expected.repositories)) return false;
  const actualKeys = Object.keys(entry.permissions).sort();
  const expectedKeys = Object.keys(expected.permissions).sort();
  if (!sameList(actualKeys, expectedKeys)) return false;
  const permissions: Readonly<Record<string, 'read' | 'write'>> = entry.permissions;
  return expectedKeys.every(key => permissions[key] === expected.permissions[key]);
}

const KILO_MCP_RELEASE_APP_GRANT = {
  installation: 'kilo-maintainer',
  repositories: ['Kilo-Org/cloud'],
  permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
} as const;

/** M64: only the protected Cloud MCP release workflow called by deploy-production may use this exception. */
function usesKiloMcpReleaseBundleException(policy: Policy, identity: GithubIdentity): boolean {
  const cloud = D53_M112_CI_BUNDLE_CARVE_OUT;
  const holdsLegacyKey =
    policy.secrets.length === 1 && policy.secrets[0] === 'KILOCODE_MAINTAINER_APP_KEY';
  const holdsPinnedGrant = matchesPinnedGithubAppGrant(policy, KILO_MCP_RELEASE_APP_GRANT);
  const grantsMatch =
    (holdsLegacyKey && (policy.dynamic.length === 0 || holdsPinnedGrant)) ||
    (policy.secrets.length === 0 && holdsPinnedGrant);
  return (
    policy.workload === 'ci-kilo-mcp-release' &&
    identity.repository === cloud.repository &&
    identity.repositoryId === cloud.repositoryId &&
    identity.repositoryOwnerId === cloud.repositoryOwnerId &&
    identity.environment === 'release-kilo-mcp' &&
    identity.refs.length === 1 &&
    identity.refs[0] === GITHUB_PRODUCTION_REF &&
    identity.jobWorkflowRefs.length === 1 &&
    identity.jobWorkflowRefs[0] ===
      'Kilo-Org/cloud/.github/workflows/kilo-mcp-release.yml@refs/heads/main' &&
    identity.callerWorkflowRefs !== undefined &&
    sameList(identity.callerWorkflowRefs, [
      'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
    ]) &&
    sameList(identity.events, CARVE_OUT_EVENTS) &&
    identity.jobWorkflowEvents === undefined &&
    policy.environments.length === 1 &&
    policy.environments[0] === 'production' &&
    grantsMatch &&
    policy.audiences.length === 0 &&
    policy.scopes.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0
  );
}

/**
 * M64 (Igor, 2026-11-28): the Vercel decision job reads both projects' tokens to compare each
 * serving deployment against the candidate, so it accepts `workflow_run` with `schedule` and
 * `workflow_dispatch` and grants production. It is not in `D53_M112_CI_BUNDLE_CARVE_OUT`: that list
 * is a broad allowance any later policy over the same file would inherit, while this job is the one
 * exact caller. The exception is policy-local and pinned to the whole policy: one workload, one
 * repository, one GitHub environment, one ref, one workflow file, its events, its manager
 * environments and its secret names, with no token, dynamic or environment grant.
 *
 * The decision workflow is reusable, so its token carries its own `job_workflow_ref` whatever
 * caller invoked it; the GitHub environment's `main`-only branch policy is what bounds the caller.
 * That is why the environment is part of this entry and why the calling jobs pass only their own
 * guarded inputs.
 *
 * A later exception, with its own workload, environment and secrets, is one more entry here; it
 * must not widen an existing entry.
 */
export const CI_VERCEL_DECISION_BUNDLE_EXCEPTION = [
  {
    workload: 'ci-vercel-decision',
    repository: 'Kilo-Org/cloud',
    repositoryId: '1145038391',
    repositoryOwnerId: '201822503',
    environment: 'production-vercel-decision',
    refs: ['refs/heads/main'],
    jobWorkflowRefs: ['Kilo-Org/cloud/.github/workflows/decide-vercel-apps.yml@refs/heads/main'],
    events: ['workflow_run', 'schedule', 'workflow_dispatch'],
    environments: ['production'],
    secrets: ['VERCEL_TOKEN_APP', 'VERCEL_TOKEN_AI_GATEWAY'],
  },
] as const;

/**
 * The one policy that accepts `issue_comment`: the meta-janitor approval, which a comment from
 * `kilo-code-bot[bot]` starts. Anyone can comment on a public pull request, so the event is not a
 * trigger-only event; the workflow itself refuses every comment that is not the bot's exact
 * SHA-bound signal, and this entry pins the whole policy: one workload, one repository and its
 * ids, one GitHub environment, one ref, one workflow file, one event and one secret, with no
 * token, dynamic or environment grant. `githubProblems` refuses `issue_comment` for every other
 * policy, so adding an event here never widens another one. The App key comes from `/shared`.
 */
export const CI_META_JANITOR_BUNDLE_EXCEPTION = [
  {
    workload: 'ci-meta-janitor-approve',
    repository: 'Kilo-Org/cloud',
    repositoryId: '1145038391',
    repositoryOwnerId: '201822503',
    environment: 'meta-janitor-approve',
    refs: ['refs/heads/main'],
    jobWorkflowRefs: ['Kilo-Org/cloud/.github/workflows/meta-janitor-approve.yml@refs/heads/main'],
    events: ['issue_comment'],
    environments: ['production'],
    secrets: ['KILOCODE_MAINTAINER_APP_KEY'],
    githubAppToken: {
      installation: 'kilo-maintainer',
      repositories: ['Kilo-Org/cloud'],
      permissions: { pull_requests: 'write' },
    },
  },
] as const;

/** True for the policy inside one `CI_META_JANITOR_BUNDLE_EXCEPTION` entry. */
function usesMetaJanitorException(policy: Policy, identity: GithubIdentity): boolean {
  return CI_META_JANITOR_BUNDLE_EXCEPTION.some(exception => {
    const holdsLegacyKey = sameList(policy.secrets, exception.secrets);
    const holdsPinnedGrant = matchesPinnedGithubAppGrant(policy, exception.githubAppToken);
    const grantsMatch =
      (holdsLegacyKey && (policy.dynamic.length === 0 || holdsPinnedGrant)) ||
      (policy.secrets.length === 0 && holdsPinnedGrant);
    return (
      policy.workload === exception.workload &&
      identity.repository === exception.repository &&
      identity.repositoryId === exception.repositoryId &&
      identity.repositoryOwnerId === exception.repositoryOwnerId &&
      identity.environment === exception.environment &&
      sameList(identity.refs, exception.refs) &&
      sameList(identity.jobWorkflowRefs, exception.jobWorkflowRefs) &&
      sameList(identity.events, exception.events) &&
      identity.jobWorkflowEvents === undefined &&
      sameList(policy.environments, exception.environments) &&
      grantsMatch &&
      policy.audiences.length === 0 &&
      policy.scopes.length === 0 &&
      Object.keys(policy.environmentGrants).length === 0
    );
  });
}

/** True for the policy inside one `CI_VERCEL_DECISION_BUNDLE_EXCEPTION` entry. */
function usesVercelDecisionException(policy: Policy, identity: GithubIdentity): boolean {
  return CI_VERCEL_DECISION_BUNDLE_EXCEPTION.some(
    exception =>
      policy.workload === exception.workload &&
      identity.repository === exception.repository &&
      identity.repositoryId === exception.repositoryId &&
      identity.repositoryOwnerId === exception.repositoryOwnerId &&
      identity.environment === exception.environment &&
      sameList(identity.refs, exception.refs) &&
      sameList(identity.jobWorkflowRefs, exception.jobWorkflowRefs) &&
      sameList(identity.events, exception.events) &&
      identity.jobWorkflowEvents === undefined &&
      sameList(policy.environments, exception.environments) &&
      sameList(policy.secrets, exception.secrets) &&
      policy.audiences.length === 0 &&
      policy.scopes.length === 0 &&
      policy.dynamic.length === 0 &&
      Object.keys(policy.environmentGrants).length === 0
  );
}

/**
 * The most active leases a policy may allow per grant: `replica-read` covers bouncer-watch's hourly
 * and daily runs, which overlap.
 */
export const LEASE_MAX_ACTIVE_CEILING: Readonly<Record<LeaseGrant, number>> = {
  'replica-read': 4,
};

/**
 * One database lease grant (design 6.3 `dynamic`): the Infisical dynamic secret, the longest and
 * the default lifetime a request gets, and how many leases of it the workload may hold at once.
 */
const LeaseDynamicGrantSchema = z.strictObject({
  grant: LeaseGrantSchema,
  maxTtlSeconds: z.number().int().min(LEASE_MIN_TTL_SECONDS),
  defaultTtlSeconds: z.number().int().min(LEASE_MIN_TTL_SECONDS),
  maxActive: z.number().int().min(1),
});

export type LeaseDynamicGrant = z.infer<typeof LeaseDynamicGrantSchema>;

export const CLOUDFLARE_DEPLOY_GRANT = 'cloudflare-deploy';

/** The most unexpired Cloudflare deploy tokens, and mints per hour, a policy may allow. */
export const CLOUDFLARE_DEPLOY_MAX_ACTIVE_CEILING = 3;
export const CLOUDFLARE_DEPLOY_MAX_PER_HOUR_CEILING = 12;

/**
 * The most mint requests one GitHub run attempt may make in an hour under a grant with
 * `maxPerRun`. Kilo-Org/cloud's deploy-workers.yml runs one job per changed Worker (31 today) in
 * parallel, each with its own token.
 */
export const CLOUDFLARE_DEPLOY_MAX_PER_RUN_CEILING = 64;

/**
 * Q71 carve-out for Cloudflare deploy grants (Q71b, decided by Igor 2026-11-27).
 * The workflow files whose deploy-only policies may accept `workflow_run` together with
 * `schedule` and `workflow_dispatch`, and grant production. Q71 refuses that elsewhere because
 * STS cannot see the upstream run. Here the deploy job already receives the stored
 * `CLOUDFLARE_API_TOKEN` on the same `workflow_run` trigger, runs main's workflow code and deploys
 * the commit that `check-deployment-changes.yml` (or the runtime publisher's admission) picked from
 * main, so a 1-hour token is no stronger than the stored token it replaces (Q65). A policy uses
 * the carve-out only when it is a Kilo-Org/cloud policy (ids below), binds a GitHub environment,
 * names only these files and holds nothing but its `cloudflare-deploy` grant.
 */
export const Q71_CLOUDFLARE_DEPLOY_CARVE_OUT = {
  repository: 'Kilo-Org/cloud',
  repositoryId: '1145038391',
  repositoryOwnerId: '201822503',
  jobWorkflowRefs: [
    'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/cloud-agent-runtime-publish.yml@refs/heads/main',
  ],
} as const;

/** A Cloudflare account, zone or permission-group id: 32 lowercase hexadecimal characters. */
export const CloudflareIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

/**
 * A permission group no deploy token may hold, matched on the name the policy declares: a token
 * that can create API tokens or manage members can make a credential that outlives the 1-hour
 * bound. A name check only catches a mistake; the pinned ids (`CLOUDFLARE_DEPLOY_PINS`), and the
 * check that Cloudflare names each returned id as the policy does, catch a group listed under
 * another name.
 */
const FORBIDDEN_PERMISSION_GROUP_NAME = /api[ _-]?tokens?|member/i;

/**
 * One Cloudflare permission group, by the id Cloudflare lists at
 * `GET /accounts/<account>/tokens/permission_groups`, resolved when the policy is written (README
 * "Cloudflare deploy tokens"). STS sends only the id. `name` is Cloudflare's name for that id: the
 * loader checks it against `FORBIDDEN_PERMISSION_GROUP_NAME`, and a minted token whose returned
 * name for the id differs is deleted. `scope` says which resource the group applies to: the account
 * of `CF_DEPLOY_ACCOUNT_ID`, or each listed zone.
 */
const CloudflarePermissionGroupSchema = z.strictObject({
  id: CloudflareIdSchema,
  name: z.string().min(1).max(100),
  scope: z.enum(['account', 'zone']),
});

/**
 * One Cloudflare deploy-token grant (design 4.5, 6.3 `dynamic`): the permission set a GitHub
 * deploy job's token carries, its lifetime, and the workload's limits. `intendedScripts` names the
 * Workers the job deploys (empty for a job that deploys none) and `intendedRoutes` the zone route
 * patterns it may add or change, for audit and review only: Cloudflare's API cannot limit an API
 * token to named Workers or routes, so the token can change every Worker and route its permission
 * groups reach in the account.
 */
export const CloudflareDeployGrantSchema = z.strictObject({
  grant: z.literal(CLOUDFLARE_DEPLOY_GRANT),
  permissionSet: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  permissionGroups: z.array(CloudflarePermissionGroupSchema).min(1).max(8),
  zones: z
    .array(CloudflareIdSchema)
    .max(CLOUDFLARE_DEPLOY_PINS.allowedZones.production.length)
    .default([]),
  intendedScripts: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/))
    .max(64)
    .default([]),
  intendedRoutes: z.array(z.string().min(1).max(256)).max(16).default([]),
  ttlSeconds: z
    .number()
    .int()
    .min(CLOUDFLARE_DEPLOY_MIN_TTL_SECONDS)
    .max(CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS)
    .default(CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS),
  maxActive: z.number().int().min(1),
  maxPerHour: z.number().int().min(1),
  /**
   * Counts `maxActive` and `maxPerHour` in GitHub run attempts (run id and attempt) instead of
   * tokens, and allows each run attempt this many mint requests per hour (`run_limit` beyond).
   * For a workflow whose parallel jobs each deploy with their own token; absent: one token each.
   */
  maxPerRun: z.number().int().min(1).max(CLOUDFLARE_DEPLOY_MAX_PER_RUN_CEILING).optional(),
});

export type CloudflareDeployGrant = z.infer<typeof CloudflareDeployGrantSchema>;

export const GITHUB_APP_TOKEN_GRANT = 'github-app-token';

/** The most mints a grant may allow per hour, and per GitHub run attempt under `maxPerRun`. */
export const GITHUB_APP_TOKEN_MAX_PER_HOUR_CEILING = 12;
export const GITHUB_APP_TOKEN_MAX_PER_RUN_CEILING = 64;
/** The most disjoint `github-app-token` entries one policy may list. */
export const GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY = 4;
/** The GitHub App installations STS signs for, by the name a policy uses. */
export const GITHUB_APP_INSTALLATION_NAMES = ['kilo-maintainer'] as const;
export type GithubAppInstallationName = (typeof GITHUB_APP_INSTALLATION_NAMES)[number];

/**
 * A permission whose `write` level lets its holder create a credential or grant that outlives the
 * one-hour token (API-token and secret stores, member and role administration, account keys), so
 * no grant may ask for it. Reads of these names are allowed.
 */
export const FORBIDDEN_GITHUB_APP_WRITE_PERMISSIONS: readonly string[] = [
  'administration',
  'dependabot_secrets',
  'environments',
  'gpg_keys',
  'keys',
  'members',
  'organization_administration',
  'organization_custom_org_roles',
  'organization_custom_roles',
  'organization_secrets',
  'organization_self_hosted_runners',
  'organization_user_blocking',
  'secrets',
];

/**
 * One GitHub App installation-token grant: the installation STS signs for, the exact repositories
 * the token may reach and the exact permissions it may carry. A caller may request a subset,
 * never more, and GitHub caps the token's life at one hour. No wildcard is expressible: the
 * repository list is explicit and the permission names come from GitHub's own list.
 */
export const GithubAppTokenGrantSchema = z.strictObject({
  grant: z.literal(GITHUB_APP_TOKEN_GRANT),
  installation: z.enum(GITHUB_APP_INSTALLATION_NAMES),
  repositories: z.array(GithubRepositoryNameSchema).min(1).max(32),
  permissions: GithubAppPermissionMapSchema,
  maxPerHour: z.number().int().min(1).max(GITHUB_APP_TOKEN_MAX_PER_HOUR_CEILING),
  /** Counts each GitHub run attempt instead, and allows it this many mints per hour. */
  maxPerRun: z.number().int().min(1).max(GITHUB_APP_TOKEN_MAX_PER_RUN_CEILING).optional(),
});

export type GithubAppTokenGrant = z.infer<typeof GithubAppTokenGrantSchema>;

export const DB_MIGRATION_LEASE_GRANT = 'db-migration-lease';

/** Ceilings on CI database migration lease grants. */
export const DB_MIGRATION_LEASE_MAX_PER_RUN_CEILING = 4;
export const DB_MIGRATION_LEASE_MAX_PER_HOUR_CEILING = 12;

/**
 * Q71 carve-out for CI database migration leases (decided by Igor 2026-12-05):
 * `deploy-production.yml` and `deploy-staging.yml` run `db-gate` on `workflow_run`, `schedule`,
 * and `workflow_dispatch` on `refs/heads/main` inside their protected GitHub environments, where
 * they previously read long-lived `POSTGRES_URL`. Replacing that password with a 15-minute
 * migration-only login is strictly narrower than the stored secret it replaces. A policy uses
 * this carve-out only when it matches the exact Kilo-Org/cloud ids, environment, main ref,
 * workflow file, and holds ONLY the `db-migration-lease` grant for `app`.
 */
export const Q71_DB_MIGRATION_LEASE_CARVE_OUT = {
  repository: 'Kilo-Org/cloud',
  repositoryId: '1145038391',
  repositoryOwnerId: '201822503',
  entries: [
    {
      environment: 'production',
      stsEnvironment: 'production',
      jobWorkflowRef: 'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
      target: 'app',
    },
    {
      environment: 'staging',
      stsEnvironment: 'staging',
      jobWorkflowRef: 'Kilo-Org/cloud/.github/workflows/deploy-staging.yml@refs/heads/main',
      target: 'app',
    },
  ],
} as const;

/**
 * One CI database migration lease grant: the target database (`app` or `uts`), the maximum lease
 * lifetime (default 15 minutes), and per-run / per-hour issuance limits.
 */
export const DbMigrationLeaseGrantSchema = z.strictObject({
  grant: z.literal(DB_MIGRATION_LEASE_GRANT),
  target: DbMigrationLeaseTargetSchema,
  ttlSeconds: z
    .number()
    .int()
    .min(DB_MIGRATION_LEASE_MIN_TTL_SECONDS)
    .max(DB_MIGRATION_LEASE_MAX_TTL_SECONDS)
    .default(DB_MIGRATION_LEASE_DEFAULT_TTL_SECONDS),
  maxPerRun: z.number().int().min(1).max(DB_MIGRATION_LEASE_MAX_PER_RUN_CEILING).default(2),
  maxPerHour: z.number().int().min(1).max(DB_MIGRATION_LEASE_MAX_PER_HOUR_CEILING).default(6),
});

export type DbMigrationLeaseGrant = z.infer<typeof DbMigrationLeaseGrantSchema>;

/**
 * The grant of a trigger-only policy (design Q64a): its GitHub job may start a migration run
 * through the migration proxy, which asks `attestGithubRun`, and nothing else. No other field: the
 * proxy holds the database login, never the job.
 */
const MigrationRunGrantSchema = z.strictObject({ grant: z.literal(MIGRATION_RUN_GRANT) });

export type MigrationRunGrant = z.infer<typeof MigrationRunGrantSchema>;

const DynamicGrantSchema = z.discriminatedUnion('grant', [
  LeaseDynamicGrantSchema,
  CloudflareDeployGrantSchema,
  GithubAppTokenGrantSchema,
  MigrationRunGrantSchema,
  DbMigrationLeaseGrantSchema,
]);

export type DynamicGrant = z.infer<typeof DynamicGrantSchema>;

export function isLeaseDynamicGrant(entry: DynamicGrant): entry is LeaseDynamicGrant {
  return LeaseGrantSchema.safeParse(entry.grant).success;
}

/** True for a trigger-only policy: one that holds the `migration-run` grant. */
export function holdsMigrationRun(policy: Policy): boolean {
  return policy.dynamic.some(entry => entry.grant === MIGRATION_RUN_GRANT);
}

/** The policy's lease entry for `grant`, or undefined when it lists none. */
export function leaseDynamicGrant(
  policy: Policy,
  grant: LeaseGrant
): LeaseDynamicGrant | undefined {
  return policy.dynamic.filter(isLeaseDynamicGrant).find(entry => entry.grant === grant);
}

/** The policy's Cloudflare deploy-token entry, or undefined when it lists none. */
export function cloudflareDeployGrant(policy: Policy): CloudflareDeployGrant | undefined {
  return policy.dynamic.find(
    (entry): entry is CloudflareDeployGrant => entry.grant === CLOUDFLARE_DEPLOY_GRANT
  );
}

/** Every GitHub App installation-token entry of the policy, in declaration order. */
export function githubAppTokenGrants(policy: Policy): GithubAppTokenGrant[] {
  return policy.dynamic.filter(
    (entry): entry is GithubAppTokenGrant => entry.grant === GITHUB_APP_TOKEN_GRANT
  );
}

/** The policy's first GitHub App installation-token entry, or undefined when it lists none. */
export function githubAppTokenGrant(policy: Policy): GithubAppTokenGrant | undefined {
  return githubAppTokenGrants(policy)[0];
}

/** The policy's DB migration lease entry, or undefined when it lists none. */
export function dbMigrationLeaseGrant(policy: Policy): DbMigrationLeaseGrant | undefined {
  return policy.dynamic.find(
    (entry): entry is DbMigrationLeaseGrant => entry.grant === DB_MIGRATION_LEASE_GRANT
  );
}

export type SecretAliases = Readonly<Record<string, string>>;

/** Grants for one STS environment or one non-production Vercel target. */
const EnvironmentGrantsSchema = z.strictObject({
  audiences: z.array(AudienceSchema.max(63)).max(64).default([]),
  scopes: z.array(ScopeSchema.max(127)).max(256).default([]),
  secrets: z.array(SecretNameSchema).max(256).default([]),
  aliases: z.record(SecretNameSchema, SecretNameSchema).optional(),
});

export const PolicySchema = z.strictObject({
  workload: WorkloadNameSchema,
  environments: z.array(StsEnvironmentSchema).min(1).max(2),
  identity: PolicyIdentitySchema,
  secrets: z.array(SecretNameSchema).max(256),
  localOnlySecrets: z.array(SecretNameSchema).max(256).optional(),
  /** Services this workload may mint a token for; empty mints nothing (default deny). */
  audiences: z.array(AudienceSchema.max(63)).max(64).default([]),
  /** Scopes it may hold, each from `STS_SCOPE_REGISTRY` and under one of `audiences`. */
  scopes: z.array(ScopeSchema.max(127)).max(256).default([]),
  /**
   * Database leases and CI deploy tokens it may request, one entry per grant; empty requests none
   * (default deny).
   */
  dynamic: z
    .array(DynamicGrantSchema)
    .max(LeaseGrantSchema.options.length + GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY + 3)
    .default([]),
  environmentGrants: z
    .partialRecord(
      z.string().regex(/^(?:production|staging|preview|custom:[A-Za-z0-9_-]{1,64})$/),
      EnvironmentGrantsSchema
    )
    .default({}),
});

export type Policy = z.infer<typeof PolicySchema> & { aliases?: SecretAliases };
export type PolicyIdentity = z.infer<typeof PolicyIdentitySchema>;

/**
 * A workload name reserved for a later policy: no environment, identity or grant, so STS serves,
 * admits, bundles, audits and hashes nothing for it, exactly as for a name with no file. The
 * workload's own change replaces `registered` and the empty `secrets` with a policy, which then
 * passes every policy and binding check.
 */
export const RegistrationSchema = z.strictObject({
  workload: WorkloadNameSchema,
  registered: z.literal(true),
  secrets: z.tuple([]),
});

/** A file that sets `registered` at all is read as a registration, never as a policy. */
export function isRegistrationDocument(document: unknown): boolean {
  return typeof document === 'object' && document !== null && Object.hasOwn(document, 'registered');
}

/** With no Vercel target, staging's refresher and snapshot see the union of its target grants. */
export function effectivePolicy(
  policy: Policy,
  environment: StsEnvironment,
  vercelTarget?: string
): Policy {
  const { environmentGrants } = policy;
  if (
    environment === 'staging' &&
    policy.identity.kind === 'vercel-oidc' &&
    policy.environments.includes(environment)
  ) {
    if (vercelTarget !== undefined) {
      const grant = environmentGrants[vercelTarget];
      return {
        ...policy,
        audiences: grant?.audiences ?? [],
        scopes: grant?.scopes ?? [],
        secrets: grant?.secrets ?? [],
        localOnlySecrets: policy.localOnlySecrets?.filter(name => grant?.secrets.includes(name)),
        ...(grant?.aliases === undefined ? {} : { aliases: grant.aliases }),
        environmentGrants: {},
      };
    }
    const grants = Object.entries(environmentGrants).flatMap(([key, grant]) =>
      key !== 'production' && grant !== undefined ? [grant] : []
    );
    const aliases = Object.fromEntries(
      grants.flatMap(grant => Object.entries(grant.aliases ?? {}))
    );
    return {
      ...policy,
      audiences: [...new Set(grants.flatMap(grant => grant.audiences))],
      scopes: [...new Set(grants.flatMap(grant => grant.scopes))],
      secrets: [...new Set(grants.flatMap(grant => grant.secrets))],
      localOnlySecrets: policy.localOnlySecrets?.filter(name =>
        grants.some(grant => grant.secrets.includes(name))
      ),
      ...(Object.keys(aliases).length === 0 ? {} : { aliases }),
      environmentGrants: {},
    };
  }
  if (Object.keys(environmentGrants).length === 0) return policy;
  const extra = environmentGrants[environment];
  return {
    ...policy,
    audiences: [...policy.audiences, ...(extra?.audiences ?? [])],
    scopes: [...policy.scopes, ...(extra?.scopes ?? [])],
    secrets: [...policy.secrets, ...(extra?.secrets ?? [])],
    ...(extra?.aliases === undefined ? {} : { aliases: extra.aliases }),
    environmentGrants: {},
  };
}

export const PolicySnapshotEntrySchema = z.strictObject({
  workload: z.string(),
  environments: z.array(z.string()),
  identity: z.string(),
  secrets: z.array(z.string()),
  // Left out for a policy without token grants, and in a snapshot stored before grants existed.
  audiences: z.array(z.string()).default([]),
  scopes: z.array(z.string()).default([]),
  // Written only for a policy with lease grants, so a reader from before leases parses the rest.
  dynamic: z.array(z.string()).optional(),
});

export const PolicySnapshotSchema = z.array(PolicySnapshotEntrySchema);

/**
 * Dynamic grants (design 6.3): at most one entry per grant, lease lifetimes within the grant's
 * ceiling, and each grant only for the identity it was built for. `replica-read` serves Workers in
 * the account (bouncer-watch); `cloudflare-deploy` and `migration-run` serve GitHub jobs.
 */
function dynamicProblems(policy: Policy, pins: CloudflareDeployPins): string[] {
  const problems: string[] = [];
  const singleGrants = policy.dynamic
    .filter(entry => entry.grant !== GITHUB_APP_TOKEN_GRANT)
    .map(entry => entry.grant);
  if (hasDuplicates(singleGrants)) {
    problems.push('dynamic lists a grant twice');
  }
  const appGrants = githubAppTokenGrants(policy);
  if (appGrants.length > GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY) {
    problems.push(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: at most ${GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY} entries per policy`
    );
  }
  const seenAppRepos = new Set<string>();
  for (const entry of appGrants) {
    const entryRepos = new Set(entry.repositories.map(repository => repository.toLowerCase()));
    for (const lower of entryRepos) {
      if (seenAppRepos.has(lower)) {
        const repository =
          entry.repositories.find(candidate => candidate.toLowerCase() === lower) ?? lower;
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: repository ${repository} appears in more than one grant`
        );
      }
      seenAppRepos.add(lower);
    }
  }
  for (const entry of policy.dynamic) {
    if (entry.grant === CLOUDFLARE_DEPLOY_GRANT) {
      problems.push(...cloudflareDeployProblems(policy, entry, pins));
      continue;
    }
    if (entry.grant === GITHUB_APP_TOKEN_GRANT) {
      problems.push(...githubAppTokenProblems(policy, entry));
      continue;
    }
    if (entry.grant === DB_MIGRATION_LEASE_GRANT) {
      problems.push(...dbMigrationLeaseProblems(policy, entry));
      continue;
    }
    if (entry.grant === MIGRATION_RUN_GRANT) {
      problems.push(...migrationRunProblems(policy));
      continue;
    }
    const ceiling = LEASE_GRANT_MAX_TTL_SECONDS[entry.grant];
    if (entry.maxTtlSeconds > ceiling) {
      problems.push(`dynamic ${entry.grant}: maxTtlSeconds is above ${ceiling}`);
    }
    if (entry.defaultTtlSeconds > entry.maxTtlSeconds) {
      problems.push(`dynamic ${entry.grant}: defaultTtlSeconds is above maxTtlSeconds`);
    }
    if (entry.maxActive > LEASE_MAX_ACTIVE_CEILING[entry.grant]) {
      problems.push(
        `dynamic ${entry.grant}: maxActive is above ${LEASE_MAX_ACTIVE_CEILING[entry.grant]}`
      );
    }
    if (entry.grant === 'replica-read' && policy.identity.kind !== 'worker-binding') {
      problems.push('dynamic replica-read is only for a worker-binding policy');
    }
  }
  return problems;
}

/**
 * True for a policy inside `Q71_DB_MIGRATION_LEASE_CARVE_OUT`: a Kilo-Org/cloud app migration
 * policy bound to `deploy-production.yml` (`production`) or `deploy-staging.yml` (`staging`) on
 * `refs/heads/main`, accepting nothing beyond `workflow_run`, `schedule`, and `workflow_dispatch`,
 * and holding ONLY its `db-migration-lease` grant.
 */
function usesDbMigrationLeaseCarveOut(policy: Policy, identity: GithubIdentity): boolean {
  const carveOut = Q71_DB_MIGRATION_LEASE_CARVE_OUT;
  const grant = dbMigrationLeaseGrant(policy);
  if (grant === undefined) return false;
  return (
    identity.repository === carveOut.repository &&
    identity.repositoryId === carveOut.repositoryId &&
    identity.repositoryOwnerId === carveOut.repositoryOwnerId &&
    identity.refs.length === 1 &&
    identity.refs[0] === GITHUB_PRODUCTION_REF &&
    identity.jobWorkflowRefs.length === 1 &&
    identity.events.every(event => CARVE_OUT_EVENTS.includes(event)) &&
    identity.jobWorkflowEvents === undefined &&
    policy.environments.length === 1 &&
    policy.dynamic.length === 1 &&
    policy.secrets.length === 0 &&
    policy.audiences.length === 0 &&
    policy.scopes.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0 &&
    carveOut.entries.some(
      entry =>
        entry.environment === identity.environment &&
        entry.stsEnvironment === policy.environments[0] &&
        entry.jobWorkflowRef === identity.jobWorkflowRefs[0] &&
        entry.target === grant.target
    )
  );
}

/**
 * A CI database migration lease serves only a GitHub job bound to a protected GitHub environment
 * on `refs/heads/main`, in every STS environment. `workflow_run` is admitted only for the pinned
 * `Q71_DB_MIGRATION_LEASE_CARVE_OUT` workflows.
 */
function dbMigrationLeaseProblems(policy: Policy, entry: DbMigrationLeaseGrant): string[] {
  const problems: string[] = [];
  const { identity } = policy;
  if (identity.kind !== 'github-oidc') {
    problems.push(`dynamic ${DB_MIGRATION_LEASE_GRANT} is only for a github-oidc policy`);
  } else {
    if (identity.environment === undefined) {
      problems.push(
        `a github-oidc policy with dynamic ${DB_MIGRATION_LEASE_GRANT} must bind identity.environment`
      );
    }
    if (identity.refs.length !== 1 || identity.refs[0] !== GITHUB_PRODUCTION_REF) {
      problems.push(
        `a github-oidc policy with dynamic ${DB_MIGRATION_LEASE_GRANT} accepts only ${GITHUB_PRODUCTION_REF}`
      );
    }
    const listsWorkflowRun =
      identity.events.includes('workflow_run') ||
      Object.values(identity.jobWorkflowEvents ?? {}).some(events =>
        events.includes('workflow_run')
      );
    if (listsWorkflowRun && !usesDbMigrationLeaseCarveOut(policy, identity)) {
      problems.push(
        `a github-oidc policy with dynamic ${DB_MIGRATION_LEASE_GRANT} accepts workflow_run only for the pinned migration deploy workflows`
      );
    }
  }
  if (entry.maxPerRun > entry.maxPerHour) {
    problems.push(`dynamic ${DB_MIGRATION_LEASE_GRANT}: maxPerRun is above maxPerHour`);
  }
  return problems;
}

/**
 * A GitHub App installation-token grant serves only a GitHub job bound to a protected GitHub
 * environment on `main`: the token can write where the App is installed, so the same main-only
 * gate as every deploy grant applies in every STS environment. No grant may hold a permission
 * whose write level can mint or grant a credential that outlives the one-hour token, and every
 * list is explicit (the schema refuses a wildcard).
 */
function githubAppTokenProblems(policy: Policy, entry: GithubAppTokenGrant): string[] {
  const problems: string[] = [];
  const { identity } = policy;
  if (identity.kind !== 'github-oidc') {
    problems.push(`dynamic ${GITHUB_APP_TOKEN_GRANT} is only for a github-oidc policy`);
  } else {
    if (identity.environment === undefined) {
      problems.push(
        `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} must bind identity.environment`
      );
    }
    if (identity.refs.length !== 1 || identity.refs[0] !== GITHUB_PRODUCTION_REF) {
      problems.push(
        `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} accepts only ${GITHUB_PRODUCTION_REF}`
      );
    }
  }
  if (hasDuplicates(entry.repositories)) {
    problems.push(`dynamic ${GITHUB_APP_TOKEN_GRANT}: repositories contains a duplicate`);
  }
  // One org-wide installation serves every repository, so a listed repository must belong to it:
  // GitHub's access-token body names only bare repository names within that owner.
  const owner = GITHUB_APP_INSTALLATIONS[entry.installation].owner;
  for (const repository of entry.repositories) {
    if (repository.slice(0, repository.indexOf('/')) !== owner) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: repository ${repository} is not owned by ${owner}, the installation's owner`
      );
    }
  }
  if (
    identity.kind === 'github-oidc' &&
    !usesKiloMcpReleaseBundleException(policy, identity) &&
    (identity.events.includes('workflow_run') ||
      Object.values(identity.jobWorkflowEvents ?? {}).some(events =>
        events.includes('workflow_run')
      ))
  ) {
    problems.push(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
  }
  const permissions: Readonly<Record<string, 'read' | 'write'>> = entry.permissions;
  for (const [name, level] of Object.entries(permissions)) {
    if (level === 'write' && FORBIDDEN_GITHUB_APP_WRITE_PERMISSIONS.includes(name)) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: permission ${name} at write can outlive the token`
      );
    }
  }
  return problems;
}

/**
 * A trigger-only policy (design Q64a): a GitHub job bound to a protected GitHub environment (a
 * production one accepts `refs/heads/main` alone, checked with the other GitHub rules) that may
 * start a migration run and hold nothing else: no secret, token grant, other dynamic grant or
 * environment grant. A token of its job then opens nothing at STS but `attestGithubRun`.
 */
function migrationRunProblems(policy: Policy): string[] {
  const problems: string[] = [];
  const { identity } = policy;
  if (identity.kind !== 'github-oidc') {
    problems.push(`dynamic ${MIGRATION_RUN_GRANT} is only for a github-oidc policy`);
  } else {
    if (identity.environment === undefined) {
      problems.push(
        `a github-oidc policy with dynamic ${MIGRATION_RUN_GRANT} must bind identity.environment`
      );
    }
    // In every environment: the job only triggers a run of what is on `main`, so no other ref has
    // a reason to trigger one.
    if (identity.refs.length !== 1 || identity.refs[0] !== GITHUB_PRODUCTION_REF) {
      problems.push(
        `a github-oidc policy with dynamic ${MIGRATION_RUN_GRANT} accepts only ${GITHUB_PRODUCTION_REF}`
      );
    }
  }
  if (
    policy.secrets.length > 0 ||
    policy.audiences.length > 0 ||
    policy.scopes.length > 0 ||
    policy.dynamic.length > 1 ||
    Object.keys(policy.environmentGrants).length > 0
  ) {
    problems.push(`a policy with dynamic ${MIGRATION_RUN_GRANT} holds nothing else`);
  }
  return problems;
}

/**
 * A Cloudflare deploy-token grant serves only a GitHub job bound to a protected GitHub environment.
 * While staging and production share one Cloudflare account
 * (`CLOUDFLARE_ACCOUNT_SHARED_ACROSS_ENVIRONMENTS`), a staging token reaches production Workers, so
 * every such grant, in every environment, accepts `refs/heads/main` alone. Every group must be one
 * of `pins.allowedGroups` with the same scope, and none may administer tokens or members, by its
 * declared name or by an id in `pins.forbiddenGroupIds`. Every zone must be in
 * `pins.allowedZones` of every environment the policy grants; every zone-scoped group needs a zone,
 * and every zone a zone-scoped group.
 */
function cloudflareDeployProblems(
  policy: Policy,
  entry: CloudflareDeployGrant,
  pins: CloudflareDeployPins
): string[] {
  const problems: string[] = [];
  const { identity } = policy;
  if (identity.kind !== 'github-oidc') {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT} is only for a github-oidc policy`);
  } else {
    if (identity.environment === undefined) {
      problems.push(
        `a github-oidc policy with dynamic ${CLOUDFLARE_DEPLOY_GRANT} must bind identity.environment`
      );
    }
    if (
      CLOUDFLARE_ACCOUNT_SHARED_ACROSS_ENVIRONMENTS &&
      identity.refs.some(ref => ref !== GITHUB_PRODUCTION_REF)
    ) {
      problems.push(
        `a github-oidc policy with dynamic ${CLOUDFLARE_DEPLOY_GRANT} accepts only ${GITHUB_PRODUCTION_REF}: staging and production share one Cloudflare account`
      );
    }
  }
  if (entry.maxActive > CLOUDFLARE_DEPLOY_MAX_ACTIVE_CEILING) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: maxActive is above ${CLOUDFLARE_DEPLOY_MAX_ACTIVE_CEILING}`
    );
  }
  if (entry.maxPerHour > CLOUDFLARE_DEPLOY_MAX_PER_HOUR_CEILING) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: maxPerHour is above ${CLOUDFLARE_DEPLOY_MAX_PER_HOUR_CEILING}`
    );
  }
  if (entry.maxPerHour < entry.maxActive) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: maxPerHour is below maxActive`);
  }
  // Under maxPerRun every active run may hold maxPerRun tokens at once; together they must fit in
  // this environment's share of the account's tokens.
  if (
    entry.maxPerRun !== undefined &&
    entry.maxActive * entry.maxPerRun > DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING
  ) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: maxActive times maxPerRun is above ${DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING}`
    );
  }
  if (hasDuplicates(entry.permissionGroups.map(group => group.id))) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permissionGroups lists a group twice`);
  }
  if (hasDuplicates(entry.zones)) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zones contains a duplicate`);
  }
  if (hasDuplicates(entry.intendedScripts)) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: intendedScripts contains a duplicate`);
  }
  if (hasDuplicates(entry.intendedRoutes)) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: intendedRoutes contains a duplicate`);
  }
  for (const group of entry.permissionGroups) {
    if (FORBIDDEN_PERMISSION_GROUP_NAME.test(group.name)) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permission group ${group.name} administers tokens or members`
      );
    }
    if (pins.forbiddenGroupIds.includes(group.id)) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permission group ${group.id} is a forbidden group (CLOUDFLARE_DEPLOY_PINS)`
      );
    }
    if (
      !pins.allowedGroups.some(allowed => allowed.id === group.id && allowed.scope === group.scope)
    ) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permission group ${group.id} (${group.scope}) is not an allowed deploy group (CLOUDFLARE_DEPLOY_PINS)`
      );
    }
  }
  for (const zone of entry.zones) {
    for (const environment of policy.environments) {
      if (!pins.allowedZones[environment].includes(zone)) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zone ${zone} is not an allowed ${environment} zone (CLOUDFLARE_DEPLOY_PINS)`
        );
      }
    }
  }
  const zoneScoped = entry.permissionGroups.some(group => group.scope === 'zone');
  if (zoneScoped && entry.zones.length === 0) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: a zone-scoped permission group needs zones`);
  }
  if (!zoneScoped && entry.zones.length > 0) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zones without a zone-scoped permission group`
    );
  }
  return problems;
}

/**
 * Token grants: every scope registered and under a listed audience, every audience used. A
 * reserved scope (`STS_RESERVED_SCOPES`, today the canary's denied probe) and its audience are
 * refused whatever the registry says, so STS denies every request for one.
 */
function grantProblems(policy: Policy, registry: StsScopeRegistry): string[] {
  const problems: string[] = [];
  if (hasDuplicates(policy.audiences)) problems.push('audiences contains a duplicate');
  if (hasDuplicates(policy.scopes)) problems.push('scopes contains a duplicate');
  for (const scope of policy.scopes) {
    const audience = scopeAudience(scope);
    if (STS_RESERVED_SCOPES.includes(scope)) {
      problems.push(`scope ${scope} is reserved and no policy may grant it`);
    }
    if (!isRegisteredStsScope(audience, scope, registry)) {
      problems.push(`scope ${scope} is not in STS_SCOPE_REGISTRY`);
    }
    if (!policy.audiences.includes(audience)) {
      problems.push(
        `scope ${scope} belongs to audience ${audience}, which audiences does not list`
      );
    }
  }
  for (const audience of policy.audiences) {
    if (STS_RESERVED_SCOPES.some(scope => scopeAudience(scope) === audience)) {
      problems.push(`audience ${audience} is reserved and no policy may grant it`);
    }
    if (audience === policy.workload) {
      problems.push(`audience ${audience} is the workload itself`);
    }
    if (!policy.scopes.some(scope => scopeAudience(scope) === audience)) {
      problems.push(`audience ${audience} has no scope`);
    }
  }
  return problems;
}

/**
 * True for a policy inside `Q71_CLOUDFLARE_DEPLOY_CARVE_OUT` (Q71b): a Kilo-Org/cloud
 * policy, by its ids, bound to a GitHub environment, naming only the carved-out workflow files,
 * accepting nothing beyond `workflow_run`, `schedule` and `workflow_dispatch`, and holding its
 * `cloudflare-deploy` grant and nothing else.
 */
function usesCloudflareDeployCarveOut(policy: Policy, identity: GithubIdentity): boolean {
  const carveOut = Q71_CLOUDFLARE_DEPLOY_CARVE_OUT;
  const files: readonly string[] = carveOut.jobWorkflowRefs;
  return (
    identity.repository === carveOut.repository &&
    identity.repositoryId === carveOut.repositoryId &&
    identity.repositoryOwnerId === carveOut.repositoryOwnerId &&
    identity.environment !== undefined &&
    identity.jobWorkflowRefs.every(entry => files.includes(entry)) &&
    identity.events.every(event => event !== 'push') &&
    policy.dynamic.length === 1 &&
    cloudflareDeployGrant(policy) !== undefined &&
    policy.secrets.length === 0 &&
    policy.audiences.length === 0 &&
    policy.scopes.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0
  );
}

const ENVIRONMENT_SUFFIX = /_(PROD|PRODUCTION|STAGING|DEV|DEVELOPMENT)$/;

function githubProblems(policy: Policy, identity: GithubIdentity): string[] {
  const problems: string[] = [];
  if (!policy.workload.startsWith(GITHUB_WORKLOAD_PREFIX)) {
    problems.push(
      `a github-oidc workload is named ${GITHUB_WORKLOAD_PREFIX}<job>; its bundle folder is /ci/<workload>`
    );
  }
  if (
    identity.legacySubject === true &&
    (identity.repository !== GITHUB_LEGACY_SUBJECT_REPOSITORY.repository ||
      identity.repositoryId !== GITHUB_LEGACY_SUBJECT_REPOSITORY.repositoryId ||
      identity.repositoryOwnerId !== GITHUB_LEGACY_SUBJECT_REPOSITORY.repositoryOwnerId)
  ) {
    problems.push(
      `identity.legacySubject is allowed only for ${GITHUB_LEGACY_SUBJECT_REPOSITORY.repository} (repository id ${GITHUB_LEGACY_SUBJECT_REPOSITORY.repositoryId}, owner id ${GITHUB_LEGACY_SUBJECT_REPOSITORY.repositoryOwnerId})`
    );
  }
  if (hasDuplicates(identity.refs)) problems.push('identity.refs contains a duplicate');
  if (hasDuplicates(identity.jobWorkflowRefs)) {
    problems.push('identity.jobWorkflowRefs contains a duplicate');
  }
  if (identity.callerWorkflowRefs !== undefined && hasDuplicates(identity.callerWorkflowRefs)) {
    problems.push('identity.callerWorkflowRefs contains a duplicate');
  }
  if (hasDuplicates(identity.events)) problems.push('identity.events contains a duplicate');
  if (identity.jobWorkflowEvents !== undefined) {
    const overrides = Object.entries(identity.jobWorkflowEvents);
    if (overrides.length === 0) problems.push('identity.jobWorkflowEvents contains no overrides');
    if (
      identity.events.includes('workflow_run') ||
      overrides.some(([, events]) => events.includes('workflow_run'))
    ) {
      problems.push('identity.jobWorkflowEvents is not allowed with workflow_run');
    }
    for (const [workflow, events] of overrides) {
      if (!identity.jobWorkflowRefs.includes(workflow)) {
        problems.push(`identity.jobWorkflowEvents names an unlisted job workflow ${workflow}`);
      }
      if (hasDuplicates(events)) {
        problems.push(`identity.jobWorkflowEvents for ${workflow} contains a duplicate event`);
      }
    }
  }
  // Q71 carve-out (Igor, 2026-11-27): a trigger-only policy holds nothing a token could read; its
  // job only asks the migration proxy to apply what is on `main`, which the proxy checks itself
  // (design Q64a). So it alone may list workflow_run with other events and grant production.
  // Q71b (Igor, 2026-11-27): the deploy-only policies of Q71_CLOUDFLARE_DEPLOY_CARVE_OUT may too.
  // D53/M112: the secret-bundle policies of D53_M112_CI_BUNDLE_CARVE_OUT may too.
  // M64: the one Vercel decision policy may too (CI_VERCEL_DECISION_BUNDLE_EXCEPTION).
  const carvedOut =
    holdsMigrationRun(policy) ||
    usesCloudflareDeployCarveOut(policy, identity) ||
    usesDbMigrationLeaseCarveOut(policy, identity) ||
    usesCiBundleCarveOut(policy, identity) ||
    usesKiloMcpReleaseBundleException(policy, identity) ||
    usesVercelDecisionException(policy, identity);
  // `issue_comment` is startable by anyone who can comment on a public pull request, so only the
  // pinned meta-janitor approval policy lists it; every other policy that lists it, in `events` or
  // in a `jobWorkflowEvents` override, fails to load.
  const listsIssueComment =
    identity.events.includes('issue_comment') ||
    Object.values(identity.jobWorkflowEvents ?? {}).some(events =>
      events.includes('issue_comment')
    );
  if (listsIssueComment && !usesMetaJanitorException(policy, identity)) {
    problems.push(
      'a github-oidc policy accepts issue_comment only as the pinned meta-janitor approval policy'
    );
  }
  if (!carvedOut && identity.events.includes('workflow_run') && identity.events.length > 1) {
    problems.push('a github-oidc policy that accepts workflow_run accepts no other event');
  }
  // A workflow_run job follows a run a pull request may have started, and its token carries the
  // default branch whatever that run was; only an environment's protection rules stand between it
  // and the policy's values, in any STS environment. STS cannot see the upstream run, so no
  // production policy accepts it, except a carved-out one.
  if (identity.events.includes('workflow_run') && identity.environment === undefined) {
    problems.push('a github-oidc policy that accepts workflow_run must bind identity.environment');
  }
  if (
    !carvedOut &&
    identity.events.includes('workflow_run') &&
    policy.environments.includes('production')
  ) {
    problems.push('a github-oidc policy that accepts workflow_run cannot grant production');
  }
  const workflowPrefix = `${identity.repository}/.github/workflows/`;
  if (identity.callerWorkflowRefs !== undefined) {
    if (identity.repoContextRef !== undefined || identity.directWorkflow === true) {
      problems.push(
        'identity.callerWorkflowRefs cannot be combined with repoContextRef or directWorkflow'
      );
    }
    for (const entry of identity.callerWorkflowRefs) {
      if (!entry.startsWith(workflowPrefix)) {
        problems.push(`caller workflow ${entry} is not a workflow file of ${identity.repository}`);
      }
      const ref = entry.slice(entry.indexOf('@') + 1);
      if (!identity.refs.includes(ref)) {
        problems.push(`caller workflow ${entry} runs on a ref that identity.refs does not list`);
      }
    }
  }
  if (identity.repoContextRef !== undefined) {
    if (identity.directWorkflow === true) {
      problems.push('identity.repoContextRef cannot be combined with directWorkflow');
    }
    const desktop = GITHUB_REPO_CONTEXT_REF_REPOSITORY;
    if (
      identity.repository !== desktop.repository ||
      identity.repositoryId !== desktop.repositoryId ||
      identity.repositoryOwnerId !== desktop.repositoryOwnerId
    ) {
      problems.push(
        `identity.repoContextRef is allowed only for ${desktop.repository} and its ids`
      );
    }
    if (identity.environment === undefined || identity.legacySubject === true) {
      problems.push('identity.repoContextRef requires an environment and forbids legacySubject');
    }
    const { callerWorkflowRef } = identity.repoContextRef;
    if (
      !callerWorkflowRef.startsWith(workflowPrefix) ||
      identity.refs.length !== 1 ||
      !callerWorkflowRef.endsWith(`@${identity.refs[0]}`)
    ) {
      problems.push('identity.repoContextRef must pin the caller workflow to the only listed ref');
    }
  }
  for (const entry of identity.jobWorkflowRefs) {
    if (!entry.startsWith(workflowPrefix)) {
      problems.push(`job workflow ${entry} is not a workflow file of ${identity.repository}`);
    }
    const ref = entry.slice(entry.indexOf('@') + 1);
    if (!identity.refs.includes(ref)) {
      problems.push(`job workflow ${entry} runs on a ref that identity.refs does not list`);
    }
  }
  if (policy.environments.includes('production')) {
    if (identity.environment === undefined) {
      problems.push('a github-oidc policy that grants production must bind identity.environment');
    }
    const pinnedException = GITHUB_PRODUCTION_REF_EXCEPTIONS.some(
      exception =>
        policy.workload === exception.workload &&
        identity.repository === exception.repository &&
        identity.repositoryId === exception.repositoryId &&
        identity.repositoryOwnerId === exception.repositoryOwnerId &&
        identity.environment === exception.environment &&
        sameList(identity.refs, exception.refs) &&
        sameList(identity.jobWorkflowRefs, exception.jobWorkflowRefs) &&
        sameList(identity.events, exception.events) &&
        identity.jobWorkflowEvents === undefined &&
        sameList(policy.environments, exception.environments) &&
        sameList(policy.secrets, exception.secrets) &&
        policy.audiences.length === 0 &&
        policy.scopes.length === 0 &&
        policy.dynamic.length === 0 &&
        Object.keys(policy.environmentGrants).length === 0
    );
    if (identity.refs.some(ref => ref !== GITHUB_PRODUCTION_REF) && !pinnedException) {
      problems.push(
        `a github-oidc policy that grants production accepts only ${GITHUB_PRODUCTION_REF}`
      );
    }
  }
  if (policy.audiences.length > 0 && identity.environment === undefined) {
    problems.push('a github-oidc policy that grants tokens must bind identity.environment');
  }
  return problems;
}

/**
 * Cross-field checks a single schema cannot express. Returns one message per problem. `registry`
 * is the scope registry the grants are checked against, and `pins` the Cloudflare permission
 * groups and zones deploy grants are checked against; tests pass their own.
 */
export function policyFileProblems(
  policy: Policy,
  registry: StsScopeRegistry = STS_SCOPE_REGISTRY,
  pins: CloudflareDeployPins = CLOUDFLARE_DEPLOY_PINS
): string[] {
  const problems = appliedPolicyProblems(policy, registry, pins);
  const vercelTargets =
    policy.identity.kind === 'vercel-oidc'
      ? policy.identity.environments.map(vercelEnvironmentKey)
      : null;
  const stagingAliases = new Map<string, string>();
  for (const [key, grants] of Object.entries(policy.environmentGrants)) {
    if (grants === undefined) continue;
    if (key === 'staging' && vercelTargets !== null) {
      problems.push('Vercel staging grants must name an exact deployment target');
      continue;
    }
    const target = key !== 'production' && key !== 'staging' ? key : undefined;
    const environment = key === 'production' ? 'production' : 'staging';
    if (target !== undefined && !vercelTargets?.includes(target)) {
      problems.push(`environmentGrants.${key} does not name a listed Vercel target`);
      continue;
    }
    if (!policy.environments.includes(environment)) {
      problems.push(`environmentGrants.${key} names an environment the policy does not list`);
    }
    if (
      grants.audiences.length + grants.scopes.length + grants.secrets.length === 0 &&
      Object.keys(grants.aliases ?? {}).length === 0
    ) {
      problems.push(`environmentGrants.${key} grants nothing`);
    }
    if (target !== undefined) {
      for (const [name, destination] of Object.entries(grants.aliases ?? {})) {
        const other = stagingAliases.get(name);
        if (other !== undefined && other !== destination) {
          problems.push(`Vercel staging targets disagree on alias ${name}`);
        }
        stagingAliases.set(name, destination);
      }
    }
    for (const problem of appliedPolicyProblems(
      effectivePolicy(policy, environment, target),
      registry,
      pins
    )) {
      if (!problems.includes(problem)) problems.push(`${key}: ${problem}`);
    }
  }
  return problems;
}

/** The checks of one policy as STS applies it: the base policy, or one environment's. */
function appliedPolicyProblems(
  policy: Policy,
  registry: StsScopeRegistry,
  pins: CloudflareDeployPins
): string[] {
  const problems: string[] = [...grantProblems(policy, registry), ...dynamicProblems(policy, pins)];
  if (hasDuplicates(policy.environments)) problems.push('environments contains a duplicate');
  if (hasDuplicates(policy.secrets)) problems.push('secrets contains a duplicate');
  if (hasDuplicates(policy.localOnlySecrets ?? [])) {
    problems.push('localOnlySecrets contains a duplicate');
  }
  for (const name of policy.localOnlySecrets ?? []) {
    if (!policy.secrets.includes(name)) problems.push(`local-only secret ${name} is not granted`);
  }
  for (const [name, target] of Object.entries(policy.aliases ?? {})) {
    if (!policy.secrets.includes(name)) problems.push(`alias ${name} is not granted in secrets`);
    if (name === target) problems.push(`alias ${name} cannot reference itself`);
    if (MINTING_SECRET_NAMES.includes(target)) {
      problems.push(`alias ${name} cannot target a minting credential`);
    }
  }
  for (const name of policy.secrets) {
    if (ENVIRONMENT_SUFFIX.test(name)) {
      problems.push(
        `secret ${name} carries an environment suffix; the manager environment picks it`
      );
    }
    if (MINTING_SECRET_NAMES.includes(name)) {
      problems.push(
        `secret ${name} is a minting credential (${MINTING_FOLDER}); no policy may be granted it`
      );
    }
  }
  if (policy.identity.kind === 'github-oidc') {
    problems.push(...githubProblems(policy, policy.identity));
  } else if (policy.workload.startsWith(GITHUB_WORKLOAD_PREFIX)) {
    // The name alone fixes the bundle folder, so a stored bundle can never move between `/ci` and
    // `/workloads` while its workload keeps its name.
    problems.push(`only a github-oidc workload is named ${GITHUB_WORKLOAD_PREFIX}<job>`);
  }
  if (policy.identity.kind === 'vercel-oidc') {
    const sources = policy.identity.environments;
    if (hasDuplicates(sources.map(vercelEnvironmentKey))) {
      problems.push('identity.environments contains a duplicate');
    }
    for (const source of sources) {
      const readable = vercelStsEnvironments(source);
      if (!readable.some(target => policy.environments.includes(target))) {
        problems.push(
          `Vercel environment ${vercelEnvironmentKey(source)} may only read ${readable.join(' or ')}, which the policy does not grant`
        );
      }
    }
    for (const target of policy.environments) {
      if (!sources.some(source => vercelStsEnvironments(source).includes(target))) {
        problems.push(`no listed Vercel environment may read ${target}`);
      }
    }
  }
  return problems;
}
