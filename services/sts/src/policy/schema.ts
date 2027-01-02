import {
  CLOUDFLARE_DEPLOY_MAX_TTL_SECONDS,
  CLOUDFLARE_DEPLOY_MIN_TTL_SECONDS,
  CloudflareDeployScriptSchema,
  DB_MIGRATION_LEASE_DEFAULT_TTL_SECONDS,
  DB_MIGRATION_LEASE_MAX_TTL_SECONDS,
  DB_MIGRATION_LEASE_MIN_TTL_SECONDS,
  DbMigrationLeaseTargetSchema,
  DbOperatorStatementTimeoutMsSchema,
  GITHUB_APP_TOKEN_MAX_REPOSITORIES,
  GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  GITHUB_REPOSITORY_OWNER_MAX_LENGTH,
  GithubAppPermissionMapSchema,
  GithubRepositoryNameSchema,
  STS_LOCAL_SCOPE_WORKLOADS,
  STS_RESERVED_SCOPES,
  STS_SCOPE_REGISTRY,
  STS_SCOPE_WORKLOADS,
  ScopeSchema,
  SecretNameSchema,
  STS_ENVIRONMENTS,
  STS_POLICY_ENV_GRANT_SECRET_FIELDS,
  STS_POLICY_SECRET_FIELDS,
  StsEnvironmentSchema,
  VERCEL_ISSUER_PREFIX,
  WorkloadNameSchema,
  isDbOperatorLeaseTarget,
  isValidDbOperatorStatementTimeoutForTarget,
  type GithubAppPermissionLevel,
  type GithubAppPermissionName,
  type StsEnvironment,
  isRegisteredStsScope,
  scopeAudience,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import {
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_BOT_TOKEN_MINT_WORKLOADS,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  utsExchangeRules,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import compiledPolicies from './compiled.generated.json';
import {
  CLOUDFLARE_DEPLOY_PERMISSION_GROUPS,
  CLOUDFLARE_DEPLOY_PINS,
  CLOUDFLARE_PRODUCTION_ZONES,
  CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID,
  type CloudflareDeployPins,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  FLY_OIDC_ISSUER_PREFIX,
  GCP_OIDC_ISSUER,
  GITHUB_APP_INSTALLATIONS,
  GITHUB_OIDC_ISSUER,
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
    new RegExp(
      `^[A-Za-z0-9-]{1,${GITHUB_REPOSITORY_OWNER_MAX_LENGTH}}/` +
        `[A-Za-z0-9._-]{1,${GITHUB_REPOSITORY_NAME_MAX_LENGTH}}/` +
        `\\.github/workflows/[A-Za-z0-9._-]{1,200}\\.ya?ml@refs/[A-Za-z0-9._/-]{1,200}$`
    )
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

/** Kilo-Org/cloud's stable identity: every pinned policy and carve-out names these exact ids. */
export const KILO_ORG_CLOUD_REPOSITORY = {
  repository: 'Kilo-Org/cloud',
  repositoryId: '1145038391',
  repositoryOwnerId: '201822503',
} as const;

/**
 * The production GitHub policies that may accept a ref other than `GITHUB_PRODUCTION_REF`, each
 * pinned to the whole policy: its workload, repository and ids, GitHub environment, one ref, one
 * workflow file at that ref, events, exactly its secrets, and either its one pinned
 * `github-app-token` grant or no token, dynamic or environment grant. A policy that differs in any
 * field is refused like any other production policy off `main`. Today it holds one entry:
 *
 * - `ci-kilocode-app-key-v2` (manager ruling M76, the pattern of M62's v2 publish rule): the
 *   `progress-commit` job of kilocode's `kilo-v2.yml` on `v2`, which opens the progress-map pull
 *   request with a Kilo Maintainer installation token it mints from STS. The job runs only on a
 *   push to `v2`; the `automation` environment admits deployments from `main` and `v2` alone.
 */
export const GITHUB_PRODUCTION_REF_EXCEPTIONS = [
  {
    workload: 'ci-kilocode-app-key-v2',
    repository: 'Kilo-Org/kilocode',
    repositoryId: '946087422',
    repositoryOwnerId: '201822503',
    legacySubject: true,
    environment: 'automation',
    refs: ['refs/heads/v2'],
    requireRefProtected: true,
    directWorkflow: true,
    jobWorkflowRefs: ['Kilo-Org/kilocode/.github/workflows/kilo-v2.yml@refs/heads/v2'],
    events: ['push'],
    environments: ['production'],
    secrets: [],
    githubAppToken: {
      installation: 'kilo-maintainer',
      repositories: ['Kilo-Org/kilocode'],
      permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
      maxPerHour: 12,
    },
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
  runnerEnvironments: z
    .array(z.enum(['github-hosted', 'self-hosted']))
    .min(1)
    .max(2)
    .optional(),
  refs: z.array(RefSchema).min(1).max(32).default([GITHUB_PRODUCTION_REF]),
  jobWorkflowRefs: z.array(JobWorkflowRefSchema).min(1).max(32),
  events: GithubEventListSchema,
  /** Require the listed workflow to run directly, not as or through a reusable workflow. */
  directWorkflow: z.literal(true).optional(),
  /**
   * Require the token's `ref_protected` claim to be `"true"`: the run's ref has branch protection
   * or a ruleset. It binds new attestations only and is left out of the identity digest, so
   * turning it on never invalidates a token already minted under the policy.
   */
  requireRefProtected: z.literal(true).optional(),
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

// Delete evidence must retain both names after the reader moves or retires.
export const INFRA_DRIFT_OVERLAP = {
  owner: 'ci-infra-bouncer-drift',
  reader: 'ci-infra-private-drift',
} as const;

/**
 * The manager folder a policy's own secrets live in (design 4.2), under the root folder the
 * refresher reads; `/shared` is the fallback for every policy.
 */
export function bundleFolder(policy: Policy): { root: '/ci' | '/workloads'; path: string } {
  const root = policy.identity.kind === 'github-oidc' ? '/ci' : '/workloads';
  // During reader overlap only this pinned job reads another workload's folder.
  const { owner, reader } = INFRA_DRIFT_OVERLAP;
  const source = policy.workload === reader ? owner : policy.workload;
  return { root, path: `${root}/${source}` };
}

/**
 * The one shared group folder a policy may opt into: the KWF workloads' common folder, inside
 * the recursive `/workloads` read the refresher already makes. It is a literal, never a
 * free-form folder selector, so no policy can point the opt-in anywhere else.
 */
export const SHARED_FOLDER_PATH = '/workloads/kwf';

/** Only a workload with this prefix may declare `sharedFolder`. */
export const SHARED_FOLDER_WORKLOAD_PREFIX = 'kwf-';

/**
 * Reserved workload name: no policy may be named `kwf`, or its own folder `/workloads/kwf`
 * would collide with the shared group folder.
 */
export const RESERVED_SHARED_FOLDER_WORKLOAD = 'kwf';

/**
 * The Vercel environment a policy may list: production only. `development` tokens come from a
 * person's `vercel env pull` or `vercel dev`, not from a deployment, and any pull request builds a
 * preview deployment, so neither binds an identity.
 */
const VercelEnvironmentSchema = z.literal('production');

export type VercelEnvironment = z.infer<typeof VercelEnvironmentSchema>;

export { VERCEL_ISSUER_PREFIX };

/** The canonical Vercel identifier body: 4-64 alphanumeric characters after the prefix. */
export const VERCEL_ID_BODY_PATTERN = '[A-Za-z0-9]{4,64}';
export const VERCEL_TEAM_ID_PATTERN = new RegExp(`^team_${VERCEL_ID_BODY_PATTERN}$`);
export const VERCEL_PROJECT_ID_PATTERN = new RegExp(`^prj_${VERCEL_ID_BODY_PATTERN}$`);
export const VERCEL_PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/**
 * Vercel function tokens after the custom-audience exchange (https://vercel.com/docs/oidc/reference).
 * The issuer is the team slug form `https://oidc.vercel.com/<teamSlug>`, the form the proof run
 * recorded on exchanged function tokens; the team id form is refused. The stable `owner_id`,
 * `project_id` and `environment` claims bind the identity; `projectName` is for people reading the
 * policy and never authorizes.
 */
export const VercelIdentitySchema = z.strictObject({
  kind: z.literal('vercel-oidc'),
  teamSlug: SlugSchema,
  teamId: z.string().regex(VERCEL_TEAM_ID_PATTERN),
  projectId: z.string().regex(VERCEL_PROJECT_ID_PATTERN),
  projectName: z.string().regex(VERCEL_PROJECT_NAME_PATTERN),
  environments: z.tuple([VercelEnvironmentSchema]),
});

const GcpIdentitySchema = z.strictObject({
  kind: z.literal('gcp-oidc'),
  serviceAccountEmail: z
    .email()
    .max(254)
    .regex(/^[a-z0-9._-]+@[a-z0-9.-]+\.gserviceaccount\.com$/),
  // IAM uniqueIds exceed the integer precision of YAML numbers. Require canonical decimal text.
  subject: z.string().regex(/^[1-9][0-9]{0,31}$/),
});

export const PolicyIdentitySchema = z.discriminatedUnion('kind', [
  WorkerBindingIdentitySchema,
  FlyIdentitySchema,
  GithubIdentitySchema,
  VercelIdentitySchema,
  GcpIdentitySchema,
]);

/**
 * The one per-kind issuer mapping shared by parsed policy identities and raw (unvalidated)
 * policy documents, so lazy issuer indexing and token verification cannot drift apart.
 */
function issuerForIdentityKind(kind: string, org: unknown, teamSlug: unknown): string | null {
  if (kind === 'fly-oidc')
    return typeof org === 'string' ? `${FLY_OIDC_ISSUER_PREFIX}${org}` : null;
  if (kind === 'vercel-oidc') {
    return typeof teamSlug === 'string' ? `${VERCEL_ISSUER_PREFIX}${teamSlug}` : null;
  }
  return kind === 'github-oidc' ? GITHUB_OIDC_ISSUER : kind === 'gcp-oidc' ? GCP_OIDC_ISSUER : null;
}

/** The issuer a parsed policy identity accepts tokens from; null for a worker binding. */
export function issuerForPolicyIdentity(identity: PolicyIdentity): string | null {
  return issuerForIdentityKind(
    identity.kind,
    identity.kind === 'fly-oidc' ? identity.org : undefined,
    identity.kind === 'vercel-oidc' ? identity.teamSlug : undefined
  );
}

/**
 * The issuer a raw (unvalidated) policy document names, read from its identity fields only.
 * Returns null for a worker binding or a document whose identity cannot name an issuer; the lazy
 * `byIssuer` lookup then never selects it, and the eager paths still reject the file.
 */
export function rawIssuerForPolicyDocument(document: unknown): string | null {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return null;
  const identity: unknown = Reflect.get(document, 'identity');
  if (typeof identity !== 'object' || identity === null || Array.isArray(identity)) return null;
  const kind: unknown = Reflect.get(identity, 'kind');
  if (typeof kind !== 'string') return null;
  return issuerForIdentityKind(
    kind,
    Reflect.get(identity, 'org'),
    Reflect.get(identity, 'teamSlug')
  );
}

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

/**
 * D53/M112 (manager ruling M112, 2026-11-27, extending Igor's D53): the Kilo-Org/cloud workflow
 * files whose secret-bundle policies may accept `workflow_run`, alone or with `schedule` and
 * workflow_dispatch`, and grant production. D53 admits those triggers for deploy-grant policies;
 * these jobs already receive the same values as stored GitHub secrets
 * on the same triggers, run main's workflow code in a GitHub environment that admits main alone,
 * and read no input from the upstream run beyond what their own guards check. A policy uses the
 * carve-out only when it is a Kilo-Org/cloud policy (ids below) on `refs/heads/main`, binds a
 * GitHub environment, names exactly one of these files, accepts no event beyond the three, holds
 * at least one secret, and grants no token, dynamic grant or environment grant. Removing a file
 * here makes its policy fail to load.
 */
export const D53_M112_CI_BUNDLE_CARVE_OUT = {
  ...KILO_ORG_CLOUD_REPOSITORY,
  jobWorkflowRefs: [
    'Kilo-Org/cloud/.github/workflows/promote-vercel-deployment.yml@refs/heads/main',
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

export const GITHUB_APP_TOKEN_GRANT = 'github-app-token';

/** One policy's pinned `github-app-token` grant: every field, limits included, matches exactly. */
type PinnedGithubAppGrant = {
  installation: GithubAppInstallationName;
  repositories: readonly string[];
  permissions: Readonly<Partial<Record<GithubAppPermissionName, GithubAppPermissionLevel>>>;
  maxPerHour: number;
  /** Absent: the grant must set no per-run limit. */
  maxPerRun?: number;
};

/** Exact comparison of a policy's one `github-app-token` grant against a pinned exception. */
function matchesPinnedGithubAppGrant(policy: Policy, expected: PinnedGithubAppGrant): boolean {
  if (policy.dynamic.length !== 1) return false;
  return matchesGithubAppGrant(githubAppTokenGrant(policy), expected);
}

function matchesGithubAppGrant(
  entry: GithubAppTokenGrant | undefined,
  expected: PinnedGithubAppGrant
): boolean {
  if (entry === undefined) return false;
  if (entry.installation !== expected.installation) return false;
  if (!sameList(entry.repositories, expected.repositories)) return false;
  if (entry.maxPerHour !== expected.maxPerHour) return false;
  // Absent is a pin of its own: a limit added to a pinned grant widens what it allows.
  if (entry.maxPerRun !== expected.maxPerRun) return false;
  const actualKeys = Object.keys(entry.permissions).sort();
  const expectedKeys = Object.keys(expected.permissions).sort();
  if (!sameList(actualKeys, expectedKeys)) return false;
  return expectedKeys.every(
    key =>
      entry.permissions[key as GithubAppPermissionName] ===
      expected.permissions[key as GithubAppPermissionName]
  );
}

const BOUNCER_INFRA_GITHUB_GRANT = {
  installation: 'kilo-infra-github',
  repositories: [
    'Kilo-Org/cloud',
    'Kilo-Org/bouncer',
    'Kilo-Org/byok_lambda',
    'Kilo-Org/kilo-workflow',
  ],
  permissions: {
    administration: 'read',
    actions: 'read',
    members: 'read',
  },
  maxPerHour: 6,
  maxPerRun: 1,
} as const satisfies PinnedGithubAppGrant;

const KILO_MCP_RELEASE_APP_GRANT = {
  installation: 'kilo-maintainer',
  repositories: ['Kilo-Org/cloud'],
  permissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
  maxPerHour: 6,
  maxPerRun: 4,
} as const;

/**
 * The one policy that accepts `issue_comment`: the meta-janitor approval, which a comment from
 * `kilo-code-bot[bot]` starts. Anyone can comment on a public pull request, so trusted parties do
 * not alone start the event; the workflow itself refuses every comment that is not the bot's exact
 * SHA-bound signal, and this entry pins the whole policy: one workload, one repository and its
 * ids, one GitHub environment, one ref, one workflow file, one event and one pinned
 * `github-app-token` grant, with no bundle secret, token or environment grant. `githubProblems`
 * refuses `issue_comment` for every other policy, so adding an event here never widens another one.
 * The fields are derived from `policy/ci-meta-janitor-approve.yaml` as compiled into
 * `compiled.generated.json` and parsed through `PolicySchema`; the pin must still match the
 * narrow exception below, so an edit that widens the YAML fails closed at module load instead of
 * moving the pin in lockstep. The pin deliberately leaves `requireRefProtected` unpinned to
 * preserve its existing contract.
 */
const CI_META_JANITOR_POLICY_KEY = 'ci-meta-janitor-approve.yaml';

/** The narrow exception `ci-meta-janitor-approve.yaml` must declare exactly. */
const CI_META_JANITOR_PINNED_POLICY: PinnedPolicy = {
  workload: 'ci-meta-janitor-approve',
  ...KILO_ORG_CLOUD_REPOSITORY,
  environment: 'meta-janitor-approve',
  refs: [GITHUB_PRODUCTION_REF],
  jobWorkflowRefs: ['Kilo-Org/cloud/.github/workflows/meta-janitor-approve.yml@refs/heads/main'],
  events: ['issue_comment'],
  environments: ['production'],
  secrets: [],
  githubAppToken: {
    installation: 'kilo-maintainer',
    repositories: ['Kilo-Org/cloud'],
    permissions: { pull_requests: 'write' },
    maxPerHour: 12,
  },
};

export function pinnedCiMetaJanitorPolicy(
  document: unknown = compiledPolicies[CI_META_JANITOR_POLICY_KEY]
): PinnedPolicy {
  // Parse the compiled declaration so schema defaults (refs, dynamic) apply before deriving.
  const policy = PolicySchema.parse(document);
  const identity = policy.identity;
  const grant = policy.dynamic.find(
    (entry): entry is GithubAppTokenGrant => entry.grant === GITHUB_APP_TOKEN_GRANT
  );
  if (
    identity.kind !== 'github-oidc' ||
    identity.environment === undefined ||
    grant === undefined
  ) {
    throw new Error(
      'compiled ci-meta-janitor-approve policy must declare a github-oidc identity with an environment and one github-app-token grant'
    );
  }
  if (!matchesPin(policy, identity, CI_META_JANITOR_PINNED_POLICY)) {
    throw new Error(
      'compiled ci-meta-janitor-approve policy must match its narrow pinned exception; widening the YAML requires updating the pin explicitly'
    );
  }
  const { installation, repositories, permissions, maxPerHour, maxPerRun } = grant;
  return {
    workload: policy.workload,
    repository: identity.repository,
    repositoryId: identity.repositoryId,
    repositoryOwnerId: identity.repositoryOwnerId,
    environment: identity.environment,
    refs: identity.refs,
    jobWorkflowRefs: identity.jobWorkflowRefs,
    events: identity.events,
    environments: policy.environments,
    secrets: policy.secrets,
    githubAppToken: {
      installation,
      repositories,
      permissions,
      maxPerHour,
      ...(maxPerRun === undefined ? {} : { maxPerRun }),
    },
  };
}

/** One policy pin: every listed field must match, and nothing may add a grant outside `secrets`. */
type PinnedPolicy = {
  workload: string;
  repository: string;
  repositoryId: string;
  repositoryOwnerId: string;
  environment: string;
  refs: readonly string[];
  /** Absent: `identity.requireRefProtected` is not pinned. */
  requireRefProtected?: true;
  /** Absent: `identity.directWorkflow` is not pinned. */
  directWorkflow?: true;
  /** Absent: `identity.legacySubject` must be absent. */
  legacySubject?: true;
  jobWorkflowRefs: readonly string[];
  events: readonly string[];
  /** Absent: `identity.callerWorkflowRefs` is not pinned. */
  callerWorkflowRefs?: readonly string[];
  environments: readonly string[];
  secrets: readonly string[];
  /** Absent: the policy must list no dynamic grant. */
  githubAppToken?: PinnedGithubAppGrant;
};

/** True when the policy exactly matches one pin, including its one `github-app-token` grant. */
function matchesPin(policy: Policy, identity: GithubIdentity, pin: PinnedPolicy): boolean {
  return (
    policy.workload === pin.workload &&
    identity.repository === pin.repository &&
    identity.repositoryId === pin.repositoryId &&
    identity.repositoryOwnerId === pin.repositoryOwnerId &&
    identity.environment === pin.environment &&
    sameList(identity.refs, pin.refs) &&
    (pin.requireRefProtected === undefined ||
      identity.requireRefProtected === pin.requireRefProtected) &&
    (pin.directWorkflow === undefined || identity.directWorkflow === pin.directWorkflow) &&
    identity.legacySubject === pin.legacySubject &&
    sameList(identity.jobWorkflowRefs, pin.jobWorkflowRefs) &&
    sameList(identity.events, pin.events) &&
    identity.jobWorkflowEvents === undefined &&
    (pin.callerWorkflowRefs === undefined ||
      (identity.callerWorkflowRefs !== undefined &&
        sameList(identity.callerWorkflowRefs, pin.callerWorkflowRefs))) &&
    sameList(policy.environments, pin.environments) &&
    sameList(policy.secrets, pin.secrets) &&
    (pin.githubAppToken === undefined
      ? policy.dynamic.length === 0
      : matchesPinnedGithubAppGrant(policy, pin.githubAppToken)) &&
    policy.audiences.length === 0 &&
    policy.scopes.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0
  );
}

/**
 * True when the policy is exactly one pin: the same workload, repository and ids, GitHub
 * environment, refs, workflow files, events, manager environments and secrets, with its one pinned
 * `github-app-token` grant, its limits included (or no dynamic grant), and no audience, scope or
 * environment grant.
 */
function matchesPinnedPolicy(policy: Policy, identity: GithubIdentity): boolean {
  return (
    isPinnedKwfWarmImageBake(policy, identity) ||
    PINNED_POLICIES.some(pin => matchesPin(policy, identity, pin))
  );
}

export const CLOUDFLARE_DEPLOY_GRANT = 'cloudflare-deploy';

const INFRA_REPOSITORY = {
  repository: 'Kilo-Org/infra',
  repositoryId: '1516558906',
  repositoryOwnerId: '201822503',
} as const;

const INFRA_APPLY_IDENTITY = {
  ...INFRA_REPOSITORY,
  workflowRef: 'Kilo-Org/infra/.github/workflows/infra-apply.yml@refs/heads/main',
  events: ['workflow_dispatch'],
} as const;

const INFRA_DRIFT_IDENTITY = {
  ...INFRA_REPOSITORY,
  workflowRef: 'Kilo-Org/infra/.github/workflows/infra-drift.yml@refs/heads/main',
  events: ['schedule'],
} as const;

const PRIVATE_PROVIDER_KEYS = [
  'BOUNCER_INFRA_AXIOM_TOKEN',
  'BOUNCER_INFRA_INFISICAL_TOKEN',
  'BOUNCER_INFRA_STRIPE_KEY',
  'BOUNCER_INFRA_SUPABASE_TOKEN',
] as const;

const PRIVATE_DRIFT_GRANTS = {
  githubAppToken: BOUNCER_INFRA_GITHUB_GRANT,
  environment: 'infra-drift',
  secrets: ['KWF_SLACK_ALERT_WEBHOOK_URL', ...PRIVATE_PROVIDER_KEYS],
  localOnlySecrets: PRIVATE_PROVIDER_KEYS,
  ttlSeconds: 900,
  maxActive: 1,
  maxPerHour: 6,
} as const;

/**
 * The pinned OpenTofu infra plan policies. Each binds one workflow file in one GitHub environment
 * on main, accepting only its pinned events and running directly; a branch, pull request, another
 * workflow file, another environment, an unlisted event, an unlisted secret, or extra scopes/grant
 * entries is refused. `localOnlySecrets` are the entries of `secrets` that never come from
 * `/shared`.
 */
export const INFRA_PLAN_POLICIES = [
  {
    workload: 'ci-infra-cloud-apply',
    ...INFRA_APPLY_IDENTITY,
    environment: 'production-infra-cloud',
    secrets: [],
    localOnlySecrets: [],
    ttlSeconds: 900,
    maxActive: 1,
    maxPerHour: 6,
  },

  {
    workload: 'ci-infra-cloud-drift',
    ...INFRA_DRIFT_IDENTITY,
    environment: 'production',
    secrets: [],
    localOnlySecrets: [],
    ttlSeconds: 900,
    maxActive: 1,
    maxPerHour: 6,
  },
  {
    workload: INFRA_DRIFT_OVERLAP.reader,
    ...INFRA_DRIFT_IDENTITY,
    ...PRIVATE_DRIFT_GRANTS,
  },
  {
    workload: 'ci-infra-bouncer-apply',
    githubAppToken: BOUNCER_INFRA_GITHUB_GRANT,
    ...INFRA_APPLY_IDENTITY,
    environment: 'production-infra-apply',
    secrets: PRIVATE_PROVIDER_KEYS,
    localOnlySecrets: PRIVATE_PROVIDER_KEYS,
    ttlSeconds: 900,
    maxActive: 1,
    maxPerHour: 6,
  },
] as const;

export const BOUNCER_PLAN_WORKLOAD = 'ci-deploy-bouncer-plan';
const BOUNCER_PLAN_PERMISSION_SET = 'bouncer-deploy-plan';
const BOUNCER_PLAN = {
  workload: BOUNCER_PLAN_WORKLOAD,
  repository: 'Kilo-Org/bouncer',
  repositoryId: '1395255492',
  repositoryOwnerId: KILO_ORG_CLOUD_REPOSITORY.repositoryOwnerId,
  workflowRef: 'Kilo-Org/bouncer/.github/workflows/deploy.yml@refs/heads/main',
  environment: 'bouncer-plan',
  events: ['schedule'],
  secrets: ['BOUNCER_DEPLOY_AXIOM_QUERY_TOKEN'],
  localOnlySecrets: [],
  ttlSeconds: 540,
  maxActive: 1,
  maxPerHour: 12,
} as const;

const PINNED_INFRA_PLAN_GRANT_KEYS: Readonly<Record<string, true>> = {
  grant: true,
  permissionSet: true,
  permissionGroups: true,
  zones: true,
  intendedScripts: true,
  intendedRoutes: true,
  ttlSeconds: true,
  maxActive: true,
  maxPerHour: true,
};

/** Only pinned read-only Cloudflare plans can omit the deployment change window. */
export function isPinnedInfraPlanPolicy(policy: Policy, identity: GithubIdentity): boolean {
  const workerPlan = policy.workload === BOUNCER_PLAN_WORKLOAD;
  const pin = workerPlan
    ? BOUNCER_PLAN
    : INFRA_PLAN_POLICIES.find(candidate => candidate.workload === policy.workload);
  if (pin === undefined) return false;
  const grant = cloudflareDeployGrant(policy);
  return (
    identity.repository === pin.repository &&
    identity.repositoryId === pin.repositoryId &&
    identity.repositoryOwnerId === pin.repositoryOwnerId &&
    identity.environment === pin.environment &&
    sameList(identity.refs, [GITHUB_PRODUCTION_REF]) &&
    sameList(identity.jobWorkflowRefs, [pin.workflowRef]) &&
    sameList(identity.events, pin.events) &&
    identity.directWorkflow === true &&
    identity.requireRefProtected === true &&
    identity.callerWorkflowRefs === undefined &&
    identity.jobWorkflowEvents === undefined &&
    identity.legacySubject === undefined &&
    identity.repoContextRef === undefined &&
    sameList(policy.environments, ['production']) &&
    ('githubAppToken' in pin
      ? policy.dynamic.length === 2 &&
        matchesGithubAppGrant(githubAppTokenGrant(policy), pin.githubAppToken)
      : policy.dynamic.length === 1) &&
    grant !== undefined &&
    Object.entries(grant).every(
      ([key, value]) =>
        value === undefined ||
        PINNED_INFRA_PLAN_GRANT_KEYS[key] === true ||
        (workerPlan && (key === 'scriptTags' || key === 'allowAllScripts' || key === 'maxPerRun'))
    ) &&
    grant.intendedScripts.length === 0 &&
    grant.intendedRoutes.length === 0 &&
    (workerPlan
      ? grant.permissionSet === BOUNCER_PLAN_PERMISSION_SET &&
        grant.maxPerRun === 1 &&
        grant.allowAllScripts === true &&
        grant.scriptTags !== undefined &&
        Object.keys(grant.scriptTags).length === 2 &&
        grant.zones.length === 0 &&
        grant.permissionGroups.length === 1 &&
        grant.permissionGroups[0].scope === 'worker' &&
        grant.permissionGroups[0].id ===
          CLOUDFLARE_DEPLOY_PERMISSION_GROUPS.individualWorkersContentReadOnly.id
      : grant.permissionGroups.every(group => group.name.endsWith(' Read'))) &&
    Object.keys(policy.aliases ?? {}).length === 0 &&
    grant.ttlSeconds === pin.ttlSeconds &&
    grant.maxActive === pin.maxActive &&
    grant.maxPerHour === pin.maxPerHour &&
    sameList(policy.secrets, pin.secrets) &&
    sameList(policy.localOnlySecrets ?? [], pin.localOnlySecrets) &&
    policy.audiences.length === 0 &&
    policy.scopes.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0
  );
}

/**
 * The scheduled image-pin watch of Kilo-Org/bouncer (`watch-image-pins.yml` on main in the
 * `infra-drift` GitHub environment). The policy owns `/ci/ci-infra-bouncer-drift`; its provider
 * keys are read by `ci-infra-private-drift` during the overlap, so the watch itself may hold only
 * the Slack webhook and must match this pin exactly.
 */
export const BOUNCER_DRIFT_WATCH = {
  workload: INFRA_DRIFT_OVERLAP.owner,
  repository: 'Kilo-Org/bouncer',
  repositoryId: '1395255492',
  repositoryOwnerId: '201822503',
  environment: 'infra-drift',
  refs: [GITHUB_PRODUCTION_REF],
  jobWorkflowRefs: ['Kilo-Org/bouncer/.github/workflows/watch-image-pins.yml@refs/heads/main'],
  events: ['schedule'],
  environments: ['production'],
  secrets: ['KWF_SLACK_ALERT_WEBHOOK_URL'],
} as const;

export function isPinnedBouncerDriftPolicy(policy: Policy): boolean {
  const { identity } = policy;
  if (identity.kind !== 'github-oidc') return false;
  return (
    policy.workload === BOUNCER_DRIFT_WATCH.workload &&
    identity.repository === BOUNCER_DRIFT_WATCH.repository &&
    identity.repositoryId === BOUNCER_DRIFT_WATCH.repositoryId &&
    identity.repositoryOwnerId === BOUNCER_DRIFT_WATCH.repositoryOwnerId &&
    identity.environment === BOUNCER_DRIFT_WATCH.environment &&
    sameList(identity.refs, BOUNCER_DRIFT_WATCH.refs) &&
    identity.requireRefProtected === true &&
    identity.directWorkflow === true &&
    identity.callerWorkflowRefs === undefined &&
    identity.jobWorkflowEvents === undefined &&
    identity.legacySubject === undefined &&
    identity.repoContextRef === undefined &&
    identity.runnerEnvironments === undefined &&
    sameList(identity.jobWorkflowRefs, BOUNCER_DRIFT_WATCH.jobWorkflowRefs) &&
    sameList(identity.events, BOUNCER_DRIFT_WATCH.events) &&
    sameList(policy.environments, BOUNCER_DRIFT_WATCH.environments) &&
    sameList(policy.secrets, BOUNCER_DRIFT_WATCH.secrets) &&
    (policy.localOnlySecrets ?? []).length === 0 &&
    Object.keys(policy.aliases ?? {}).length === 0 &&
    policy.dynamic.length === 0 &&
    policy.audiences.length === 0 &&
    policy.scopes.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0 &&
    policy.sharedFolder === undefined
  );
}

/**
 * The most unexpired Cloudflare deploy tokens, and mints per hour, a policy may allow. 30 an hour
 * covers a publisher that runs once per main merge in the busiest hour.
 */
export const CLOUDFLARE_DEPLOY_MAX_ACTIVE_CEILING = 3;
export const CLOUDFLARE_DEPLOY_MAX_PER_HOUR_CEILING = 30;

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
  ...KILO_ORG_CLOUD_REPOSITORY,
  jobWorkflowRefs: [
    'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/deploy-sts.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/deploy-uts.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/deploy-uts-feed.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/deploy-audit-relay.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/deploy-internal-read-proxy.yml@refs/heads/main',
    'Kilo-Org/cloud/.github/workflows/deploy-cloud-agent-next.yml@refs/heads/main',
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
 * of `CF_DEPLOY_ACCOUNT_ID`, each listed zone, or the selected Workers.
 */
const CloudflarePermissionGroupSchema = z.strictObject({
  id: CloudflareIdSchema,
  name: z.string().min(1).max(100),
  scope: z.enum(['account', 'zone', 'worker']),
});

/** Symbolic permission-group keys a policy may use instead of inlining a catalog record. */
const CloudflarePermissionGroupKeySchema = z.enum(
  Object.keys(CLOUDFLARE_DEPLOY_PERMISSION_GROUPS) as [
    keyof typeof CLOUDFLARE_DEPLOY_PERMISSION_GROUPS,
    ...(keyof typeof CLOUDFLARE_DEPLOY_PERMISSION_GROUPS)[],
  ]
);

/** A permission-group catalog key resolves to its canonical `{ id, name, scope }` record. */
const CloudflarePermissionGroupEntrySchema = z
  .union([CloudflarePermissionGroupSchema, CloudflarePermissionGroupKeySchema])
  .transform(value =>
    typeof value === 'string' ? CLOUDFLARE_DEPLOY_PERMISSION_GROUPS[value] : value
  );

/** A per-script entry may name a catalog key, which resolves to the group's id. */
const CloudflarePermissionGroupIdOrKeySchema = z
  .union([CloudflareIdSchema, CloudflarePermissionGroupKeySchema])
  .transform(value =>
    typeof value === 'string' && Object.hasOwn(CLOUDFLARE_DEPLOY_PERMISSION_GROUPS, value)
      ? CLOUDFLARE_DEPLOY_PERMISSION_GROUPS[
          value as keyof typeof CLOUDFLARE_DEPLOY_PERMISSION_GROUPS
        ].id
      : value
  );

/** Symbolic production-zone names a policy may use instead of raw zone ids. */
const CloudflareProductionZoneNameSchema = z.enum(
  Object.keys(CLOUDFLARE_PRODUCTION_ZONES) as [
    keyof typeof CLOUDFLARE_PRODUCTION_ZONES,
    ...(keyof typeof CLOUDFLARE_PRODUCTION_ZONES)[],
  ]
);

/** A zone entry may name the canonical production zone, which resolves to its pinned id. */
const CloudflareZoneSchema = z
  .union([CloudflareIdSchema, CloudflareProductionZoneNameSchema])
  .transform(value =>
    typeof value === 'string' && Object.hasOwn(CLOUDFLARE_PRODUCTION_ZONES, value)
      ? CLOUDFLARE_PRODUCTION_ZONES[value as keyof typeof CLOUDFLARE_PRODUCTION_ZONES]
      : value
  );

// https://developers.cloudflare.com/workers/configuration/routing/routes/#validity
const CloudflareRoutePatternSchema = z
  .string()
  .max(256)
  .regex(
    /^(?:https?:\/\/)?(?:\*\.?)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?:\/[^\s*?#<>\\]*\*?)?$/i
  );

/**
 * One Cloudflare deploy-token grant (design 4.5, 6.3 `dynamic`): the permission set a GitHub
 * deploy job's token carries, its lifetime, and the workload's limits. `intendedScripts` names the
 * Workers the job deploys (empty for a job that deploys none) and `intendedRoutes` the zone route
 * patterns it may add or change for audit and review. `scriptTags` maps each Worker to its Cloudflare script tag.
 * A mint selects one tag by name, or every tag when `allowAllScripts` is set and the request
 * names no Worker. Writable tags use `Individual Workers Editor`; the Bouncer plan instead
 * grants read-only access to both tags and declares no intended changes.
 */
export const CloudflareDeployGrantSchema = z.strictObject({
  grant: z.literal(CLOUDFLARE_DEPLOY_GRANT),
  permissionSet: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  permissionGroups: z.array(CloudflarePermissionGroupEntrySchema).min(1).max(8),
  zones: z
    .array(CloudflareZoneSchema)
    .max(CLOUDFLARE_DEPLOY_PINS.allowedZones.production.length)
    .default([]),
  intendedScripts: z.array(CloudflareDeployScriptSchema).max(64).default([]),
  scriptTags: z.record(CloudflareDeployScriptSchema, CloudflareIdSchema).optional(),
  /**
   * Per-script narrowing of `permissionGroups`: `script -> group ids`. A mint naming a script
   * listed here carries only the intersection with the base groups; a script not listed (and
   * every grant without this field) keeps the base set unchanged. The loader refuses a key
   * outside `intendedScripts`/`scriptTags` and any id outside the pins or the base groups.
   */
  permissionGroupsByScript: z
    .record(CloudflareDeployScriptSchema, z.array(CloudflarePermissionGroupIdOrKeySchema))
    .optional(),
  /** When set, narrows `zones` for every tagged script with an effective zone-scoped group. */
  zonesByScript: z
    .record(
      CloudflareDeployScriptSchema,
      z
        .array(CloudflareZoneSchema)
        .min(1)
        .max(CLOUDFLARE_DEPLOY_PINS.allowedZones.production.length)
    )
    .optional(),
  allowAllScripts: z.literal(true).optional(),
  intendedRoutes: z.array(CloudflareRoutePatternSchema).max(16).default([]),
  /**
   * Per-script route tuples: `script -> patterns`. Required for grants with routes and multiple
   * scripts so the window check expects only the exact `(zone, pattern, script)` tuple.
   */
  intendedRoutesByScript: z
    .record(CloudflareDeployScriptSchema, z.array(CloudflareRoutePatternSchema).max(16))
    .optional(),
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

/**
 * The most mints a `github-oidc` grant may allow per hour through `maxPerHour`; `maxPerRun`
 * has the separate `GITHUB_APP_TOKEN_MAX_PER_RUN_CEILING`.
 */
export const GITHUB_APP_TOKEN_MAX_PER_HOUR_CEILING = 12;
/** The most mints a read-only Vercel or non-fleet GCP grant may allow per hour. */
export const GITHUB_APP_TOKEN_READ_ONLY_MAX_PER_HOUR_CEILING = 60;
/**
 * The most mints the pinned read-only KWF fixer fleet (`kwf-fixer` / `kwf-fixer-launcher` on
 * `kwf-readonly`) may allow per hour at 64-worker / 120-launches-per-hour scale.
 */
export const KWF_READONLY_FLEET_MAX_PER_HOUR_CEILING = 240;
export const KWF_READONLY_FLEET_WORKLOADS: readonly Readonly<{
  workload: string;
  serviceAccountEmail: string;
  subject: string;
}>[] = [
  {
    workload: 'kwf-fixer',
    serviceAccountEmail: 'kwf-fixer@kilocode.iam.gserviceaccount.com',
    subject: '102614159542622075779',
  },
  {
    workload: 'kwf-fixer-launcher',
    serviceAccountEmail: 'kwf-fixer-launcher@kilocode.iam.gserviceaccount.com',
    subject: '100757197578204354553',
  },
];

export function isPinnedKwfReadonlyFleetIdentity(
  policy: Readonly<{ workload: string; identity: Policy['identity'] }>
): boolean {
  const { identity } = policy;
  return (
    identity.kind === 'gcp-oidc' &&
    KWF_READONLY_FLEET_WORKLOADS.some(
      pinned =>
        pinned.workload === policy.workload &&
        pinned.serviceAccountEmail === identity.serviceAccountEmail &&
        pinned.subject === identity.subject
    )
  );
}
export const GITHUB_APP_TOKEN_MAX_PER_RUN_CEILING = 64;
/** The most disjoint `github-app-token` entries one policy may list. */
export const GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY = 4;
/** The GitHub App installations STS signs for, by the name a policy uses. */
export type GithubAppInstallationName = keyof typeof GITHUB_APP_INSTALLATIONS;
/**
 * The keys of the installation table are exactly its name union; the tuple type keeps `z.enum`'s
 * non-empty contract.
 */
export const GITHUB_APP_INSTALLATION_NAMES = Object.keys(GITHUB_APP_INSTALLATIONS) as [
  GithubAppInstallationName,
  ...GithubAppInstallationName[],
];

/**
 * The one GCP workload that may hold a write `github-app-token` grant, and the only installation
 * it may write through. This cap mirrors the live `kilo-kwf-publisher` App's installed permissions
 * (including `workflows: write` for guarded CI-domain workflow PRs on cloud and bouncer), so
 * PR grants cannot widen the cap (any other name, `checks`/`statuses` at write, or
 * `administration` at any level, is refused). `metadata: read` is implicit on every GitHub
 * installation token and never listed.
 */
export const KWF_PUBLISHER_WORKLOAD = 'kwf-publisher';
/** The exact GCP identity the one write grant is pinned to: a workload merely named `kwf-publisher` never qualifies. */
export const KWF_PUBLISHER_SERVICE_ACCOUNT_EMAIL = 'kwf-publisher@kilocode.iam.gserviceaccount.com';
export const KWF_PUBLISHER_GCP_SUBJECT = '105242345012212103847';
/**
 * The most mints the pinned `kwf-publisher` write grant may allow per hour: the fixer fleet's
 * rate, since every fix it lands is one publish.
 */
export const KWF_PUBLISHER_MAX_PER_HOUR_CEILING = KWF_READONLY_FLEET_MAX_PER_HOUR_CEILING;

export function isPinnedKwfPublisherIdentity(
  policy: Readonly<{ workload: string; identity: Policy['identity'] }>
): boolean {
  const { identity } = policy;
  return (
    identity.kind === 'gcp-oidc' &&
    policy.workload === KWF_PUBLISHER_WORKLOAD &&
    identity.serviceAccountEmail === KWF_PUBLISHER_SERVICE_ACCOUNT_EMAIL &&
    identity.subject === KWF_PUBLISHER_GCP_SUBJECT
  );
}

function isPublisherChecksGrant(policy: Policy, entry: GithubAppTokenGrant): boolean {
  return (
    entry.permissions.checks === 'write' &&
    entry.installation === 'kwf-publisher' &&
    isPinnedKwfPublisherIdentity(policy) &&
    policy.environments.length === 1 &&
    policy.environments[0] === 'production' &&
    entry.repositories.length === 1 &&
    entry.repositories[0] === 'Kilo-Org/cloud' &&
    Object.keys(entry.permissions).length === 1
  );
}

export const KWF_PUBLISHER_PERMISSION_CAPS: Readonly<
  Partial<Record<GithubAppPermissionName, GithubAppPermissionLevel>>
> = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  workflows: 'write',
  checks: 'read',
  statuses: 'read',
};
export const KWF_PUBLISHER_WRITE_PERMISSIONS: readonly GithubAppPermissionName[] = (
  Object.keys(KWF_PUBLISHER_PERMISSION_CAPS) as GithubAppPermissionName[]
).filter(name => KWF_PUBLISHER_PERMISSION_CAPS[name] === 'write');
export const KWF_PUBLISHER_WORKFLOWS_WRITE_REPOS: readonly string[] = [
  'Kilo-Org/cloud',
  'Kilo-Org/bouncer',
];

/**
 * The sole GitHub Actions workload that may mint tokens for `kilo-release-committer`: the
 * hardened `release-push` job of `Kilo-Org/kilocode/.github/workflows/publish.yml` in the
 * protected `release-commit-push` environment. Capped to `contents: write` on `Kilo-Org/kilocode`.
 */
export const KILOCODE_RELEASE_COMMITTER_WORKLOAD = 'ci-kilocode-release-push';
export const KILOCODE_RELEASE_COMMITTER_REPOSITORY = 'Kilo-Org/kilocode';
export const KILOCODE_RELEASE_COMMITTER_REPOSITORY_ID = '946087422';
export const KILOCODE_RELEASE_COMMITTER_OWNER_ID = '201822503';
export const KILOCODE_RELEASE_COMMITTER_ENVIRONMENT = 'release-commit-push';
export const KILOCODE_RELEASE_COMMITTER_WORKFLOW_REF =
  'Kilo-Org/kilocode/.github/workflows/publish.yml@refs/heads/main';

/**
 * Hard pin for `ci-kwf-deps-bump`: only `Kilo-Org/kilo-workflow`'s `weekly-deps-bump.yml` on main,
 * in the main-only protected GitHub environment `kwf-deps-bump`, running directly on `schedule` or
 * `workflow_dispatch`, may mint a `kwf-publisher` installation token. The token is limited to
 * `Kilo-Org/kilo-workflow` with `contents` and `pull_requests` at write and at most 4 mints/hour.
 */
export const KWF_DEPS_BUMP_WORKLOAD = 'ci-kwf-deps-bump';
export const KWF_DEPS_BUMP_REPOSITORY = 'Kilo-Org/kilo-workflow';
export const KWF_DEPS_BUMP_REPOSITORY_ID = '1318016543';
export const KWF_DEPS_BUMP_OWNER_ID = '201822503';
export const KWF_DEPS_BUMP_ENVIRONMENT = 'kwf-deps-bump';
export const KWF_DEPS_BUMP_WORKFLOW_REF =
  'Kilo-Org/kilo-workflow/.github/workflows/weekly-deps-bump.yml@refs/heads/main';
export const KWF_DEPS_BUMP_ALLOWED_EVENTS = ['schedule', 'workflow_dispatch'] as const;
export const KWF_DEPS_BUMP_MAX_PER_HOUR_CEILING = 4;

export function isPinnedKwfDepsBumpIdentity(
  policy: Readonly<{
    workload: string;
    identity: Policy['identity'];
    environments: readonly string[];
  }>
): boolean {
  const { identity } = policy;
  return (
    identity.kind === 'github-oidc' &&
    policy.workload === KWF_DEPS_BUMP_WORKLOAD &&
    policy.environments.length === 1 &&
    policy.environments[0] === 'production' &&
    identity.repository === KWF_DEPS_BUMP_REPOSITORY &&
    identity.repositoryId === KWF_DEPS_BUMP_REPOSITORY_ID &&
    identity.repositoryOwnerId === KWF_DEPS_BUMP_OWNER_ID &&
    identity.environment === KWF_DEPS_BUMP_ENVIRONMENT &&
    identity.refs.length === 1 &&
    identity.refs[0] === GITHUB_PRODUCTION_REF &&
    identity.jobWorkflowRefs.length === 1 &&
    identity.jobWorkflowRefs[0] === KWF_DEPS_BUMP_WORKFLOW_REF &&
    identity.directWorkflow === true &&
    identity.requireRefProtected === true &&
    identity.events.length > 0 &&
    identity.events.every(event =>
      (KWF_DEPS_BUMP_ALLOWED_EVENTS as readonly string[]).includes(event)
    ) &&
    identity.jobWorkflowEvents === undefined &&
    identity.callerWorkflowRefs === undefined
  );
}

// STS cannot see the upstream workflow_run. Only the protected, direct bake job can
// publish, and its policy must contain exactly this grant and no other capability.
const KWF_WARM_IMAGE_BAKE = {
  workload: 'ci-kwf-warm-image-bake',
  repository: KWF_DEPS_BUMP_REPOSITORY,
  repositoryId: KWF_DEPS_BUMP_REPOSITORY_ID,
  repositoryOwnerId: KWF_DEPS_BUMP_OWNER_ID,
  environment: 'kwf-warm-image-bake',
  refs: [GITHUB_PRODUCTION_REF],
  requireRefProtected: true,
  jobWorkflowRefs: [
    'Kilo-Org/kilo-workflow/.github/workflows/bake-warm-runner-image.yml@refs/heads/main',
  ],
  events: ['workflow_run', 'workflow_dispatch'],
  environments: ['production'],
  secrets: [],
  githubAppToken: {
    installation: 'kwf-publisher',
    repositories: [KWF_DEPS_BUMP_REPOSITORY],
    permissions: { contents: 'write', pull_requests: 'write' },
    maxPerHour: KWF_DEPS_BUMP_MAX_PER_HOUR_CEILING,
  },
} as const satisfies PinnedPolicy;

function isPinnedKwfWarmImageBake(policy: Policy, identity: GithubIdentity): boolean {
  return (
    identity.directWorkflow === true &&
    identity.callerWorkflowRefs === undefined &&
    matchesPin(policy, identity, KWF_WARM_IMAGE_BAKE)
  );
}

/**
 * Hard pin for `kilo-env-sync`: only reusable `reconcile-env-vars.yml` runs in a repo's protected
 * `production-env-sync` environment under `Kilo-Org` (`ownerId: 201822503`), with explicit
 * `callerWorkflowRefs` and `events` limited to `push`, `schedule`, and `workflow_dispatch`.
 * Each policy may mint ONLY `actions_variables` for its own repository.
 */
export const KILO_ENV_SYNC_OWNER_ID = '201822503';
export const KILO_ENV_SYNC_ENVIRONMENT = 'production-env-sync';
export const KILO_ENV_SYNC_WORKFLOW_REF =
  'Kilo-Org/cloud/.github/workflows/reconcile-env-vars.yml@refs/heads/main';
export const KILO_ENV_SYNC_ALLOWED_EVENTS: readonly string[] = [
  'push',
  'schedule',
  'workflow_dispatch',
];

function isPinnedKiloEnvSyncPolicy(policy: Policy): boolean {
  const { identity } = policy;
  return (
    policy.environments.length === 1 &&
    policy.environments[0] === 'production' &&
    identity.kind === 'github-oidc' &&
    identity.repositoryOwnerId === KILO_ENV_SYNC_OWNER_ID &&
    identity.environment === KILO_ENV_SYNC_ENVIRONMENT &&
    identity.refs.length === 1 &&
    identity.refs[0] === 'refs/heads/main' &&
    identity.requireRefProtected === true &&
    identity.jobWorkflowRefs?.length === 1 &&
    identity.jobWorkflowRefs[0] === KILO_ENV_SYNC_WORKFLOW_REF &&
    identity.callerWorkflowRefs !== undefined &&
    identity.callerWorkflowRefs.length >= 1 &&
    identity.events.length >= 1 &&
    identity.events.every(event => KILO_ENV_SYNC_ALLOWED_EVENTS.includes(event)) &&
    identity.jobWorkflowEvents === undefined &&
    identity.directWorkflow !== true &&
    policy.secrets.length === 0 &&
    policy.scopes.length === 0 &&
    policy.audiences.length === 0 &&
    Object.keys(policy.environmentGrants).length === 0 &&
    policy.dynamic.length === 1 &&
    policy.dynamic[0]?.grant === GITHUB_APP_TOKEN_GRANT &&
    policy.dynamic[0].installation === 'kilo-env-sync'
  );
}

/**
 * Hard pin for `kilo-kwf-gh-runner`: only the production `kwf-webhook` GCP workload
 * (`kwf-webhook@kilocode.iam.gserviceaccount.com`, subject `106228513654147855689`) may mint
 * installation tokens for `kilo-kwf-gh-runner`, strictly on `Kilo-Org/cloud` with `actions`
 * (`read`/`write`) and `organization_self_hosted_runners` (`read`/`write`) only (zero repo
 * `administration`, `contents`, `workflows`, or other permissions).
 */
export const KWF_GH_RUNNER_WORKLOAD = 'kwf-webhook';
export const KWF_GH_RUNNER_SERVICE_ACCOUNT_EMAIL = 'kwf-webhook@kilocode.iam.gserviceaccount.com';
export const KWF_GH_RUNNER_GCP_SUBJECT = '106228513654147855689';
export const KWF_GH_RUNNER_REPOSITORY = 'Kilo-Org/cloud';
export const KWF_GH_RUNNER_MAX_PER_HOUR_CEILING = 120;
export const KWF_GH_RUNNER_ALLOWED_PERMISSIONS: readonly GithubAppPermissionName[] = [
  'actions',
  'organization_self_hosted_runners',
];

export function isPinnedKwfGhRunnerIdentity(
  policy: Readonly<{ workload: string; identity: Policy['identity'] }>
): boolean {
  const { identity } = policy;
  return (
    identity.kind === 'gcp-oidc' &&
    policy.workload === KWF_GH_RUNNER_WORKLOAD &&
    identity.serviceAccountEmail === KWF_GH_RUNNER_SERVICE_ACCOUNT_EMAIL &&
    identity.subject === KWF_GH_RUNNER_GCP_SUBJECT
  );
}

/**
 * A permission whose `write` level lets its holder create a credential or grant that outlives the
 * one-hour token (API-token and secret stores, member and role administration, account keys), so
 * no grant may ask for it. Reads of these names are allowed.
 */
export const FORBIDDEN_GITHUB_APP_WRITE_PERMISSIONS: readonly GithubAppPermissionName[] = [
  'administration',
  'dependabot_secrets',
  'environments',
  'gpg_keys',
  'keys',
  'members',
  'organization_administration',
  'organization_custom_org_roles',
  'organization_custom_roles',
  'organization_hooks',
  'organization_secrets',
  'organization_self_hosted_runners',
  'organization_user_blocking',
  'repository_hooks',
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
  repositories: z.array(GithubRepositoryNameSchema).min(1).max(GITHUB_APP_TOKEN_MAX_REPOSITORIES),
  permissions: GithubAppPermissionMapSchema,
  maxPerHour: z.number().int().min(1).max(KWF_READONLY_FLEET_MAX_PER_HOUR_CEILING),
  /** Counts each GitHub run attempt instead, and allows it this many mints per hour. */
  maxPerRun: z.number().int().min(1).max(GITHUB_APP_TOKEN_MAX_PER_RUN_CEILING).optional(),
});

export type GithubAppTokenGrant = z.infer<typeof GithubAppTokenGrantSchema>;

export const DB_MIGRATION_LEASE_GRANT = 'db-migration-lease';

/** Ceilings on CI database migration lease grants. */
export const DB_MIGRATION_LEASE_MAX_PER_RUN_CEILING = 4;
export const DB_MIGRATION_LEASE_MAX_PER_HOUR_CEILING = 120;

/**
 * Q71 carve-out for CI database migration leases (decided by Igor 2026-12-05):
 * `deploy-production.yml` runs `db-gate` on `workflow_run`, `schedule`, and
 * `workflow_dispatch` on `refs/heads/main` inside its protected GitHub environment, where it
 * previously read a long-lived `POSTGRES_URL`. Replacing that password with a bounded,
 * migration-only login (the 15-minute schema default, raised to 30 minutes to cover
 * deploy-production.yml's db-gate timeout) is strictly narrower than the stored secret it
 * replaces. A policy uses
 * this carve-out only when it matches the exact Kilo-Org/cloud ids, environment, main ref,
 * workflow file, and holds ONLY the `db-migration-lease` grant for that entry's target.
 */
export const Q71_DB_MIGRATION_LEASE_CARVE_OUT = {
  ...KILO_ORG_CLOUD_REPOSITORY,
  entries: [
    {
      environment: 'production',
      stsEnvironment: 'production',
      jobWorkflowRef: 'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
      target: 'app',
    },
  ],
} as const;

/**
 * One CI database migration lease grant: the target database (`app`, `uts`, `app-readonly`, or
 * `app-dml`), the maximum lease lifetime (default 15 minutes), and per-run / per-hour issuance
 * limits. An operator target also bounds the login's `statement_timeout`.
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
  maxPerHour: z.number().int().min(1).max(DB_MIGRATION_LEASE_MAX_PER_HOUR_CEILING).default(60),
  /** Operator targets only: the default `statement_timeout`, in milliseconds. */
  defaultStatementTimeoutMs: DbOperatorStatementTimeoutMsSchema.optional(),
  /** Operator targets only: the largest `statement_timeout` a caller may request. */
  maxStatementTimeoutMs: DbOperatorStatementTimeoutMsSchema.optional(),
});

export type DbMigrationLeaseGrant = z.infer<typeof DbMigrationLeaseGrantSchema>;
const DynamicGrantSchema = z.discriminatedUnion('grant', [
  CloudflareDeployGrantSchema,
  GithubAppTokenGrantSchema,
  DbMigrationLeaseGrantSchema,
]);

export type DynamicGrant = z.infer<typeof DynamicGrantSchema>;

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

/** The audiences a scope list grants: each scope's audience, once, in first-use order. */
function audiencesOf(scopes: readonly string[]): string[] {
  return [...new Set(scopes.map(scopeAudience))];
}

/**
 * The effective secret list of a policy or environment grant: declared secrets first, then any
 * local-only secret not already declared. Duplicates within either list are preserved so the
 * cross-field checks can still reject them, while a name repeated in both lists is listed once.
 */
function unionSecrets(
  secrets: readonly string[],
  localOnlySecrets: readonly string[] | undefined
): string[] {
  if (localOnlySecrets === undefined) return [...secrets];
  const declared = new Set(secrets);
  return [...secrets, ...localOnlySecrets.filter(name => !declared.has(name))];
}

/**
 * Merges an environment's secret grants into the base list. A name that the environment only
 * restricts to local-only use is already granted when the base lists it, so that entry is not a
 * duplicate. Explicit environment grants and duplicates within the environment list stay
 * duplicated so the cross-field checks still reject them.
 */
function mergeEnvironmentSecrets(
  base: readonly string[] | undefined,
  extra: readonly string[] | undefined,
  declared: readonly string[] | undefined
): string[] | undefined {
  if (extra === undefined) return base === undefined ? undefined : [...base];
  const baseList = base ?? [];
  const baseSecrets = new Set(baseList);
  const declaredList = declared ?? extra;
  const declaredSecrets = new Set(declaredList);
  // A local-only name not also declared explicitly is a restriction when the base already grants
  // it, so it does not repeat the base grant; every other derived name extends the list.
  const derived = extra.filter(name => !declaredSecrets.has(name) && !baseSecrets.has(name));
  return [...baseList, ...declaredList, ...derived];
}

/** Grants for one STS environment. */
export const EnvironmentGrantsInputSchema = z.strictObject({
  scopes: z.array(ScopeSchema.max(127)).max(256).default([]),
  [STS_POLICY_ENV_GRANT_SECRET_FIELDS[0]]: z.array(SecretNameSchema).max(256).default([]),
  [STS_POLICY_ENV_GRANT_SECRET_FIELDS[1]]: z.array(SecretNameSchema).max(256).optional(),
  /**
   * Dynamic grants for this exact environment. Only an installation-token grant may sit here:
   * the deploy-token capacity check reads the base policy.
   */
  dynamic: z
    .array(GithubAppTokenGrantSchema)
    .max(GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY)
    .default([]),
  [STS_POLICY_ENV_GRANT_SECRET_FIELDS[2]]: z.record(SecretNameSchema, SecretNameSchema).optional(),
});

const EnvironmentGrantsSchema = EnvironmentGrantsInputSchema.transform(grants => ({
  audiences: audiencesOf(grants.scopes),
  scopes: grants.scopes,
  secrets: unionSecrets(grants.secrets, grants.localOnlySecrets),
  // Keep the explicit grants so effectivePolicy can tell an explicit repeat from a local-only
  // restriction of an already-granted base secret when checking for duplicates.
  declaredSecrets: grants.secrets,
  localOnlySecrets: grants.localOnlySecrets,
  dynamic: grants.dynamic,
  aliases: grants.aliases,
}));

export const PolicyInputSchema = z.strictObject({
  workload: WorkloadNameSchema,
  environments: z.array(StsEnvironmentSchema).min(1).max(2),
  identity: PolicyIdentitySchema,
  [STS_POLICY_SECRET_FIELDS[0]]: z.array(SecretNameSchema).max(256).default([]),
  [STS_POLICY_SECRET_FIELDS[1]]: z.array(SecretNameSchema).max(256).optional(),
  sharedFolder: z.literal(SHARED_FOLDER_PATH).optional(),
  /** Scopes it may hold, each from `STS_SCOPE_REGISTRY`; `audiences` derives from them. */
  scopes: z.array(ScopeSchema.max(127)).max(256).default([]),
  /**
   * CI deploy, migration-lease, and GitHub App token grants it may request: up to
   * `GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY` disjoint `github-app-token` entries plus at most
   * one `cloudflare-deploy` and one `db-migration-lease`; empty requests none.
   */
  dynamic: z
    .array(DynamicGrantSchema)
    .max(GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY + 2)
    .default([]),
  environmentGrants: z.partialRecord(StsEnvironmentSchema, EnvironmentGrantsSchema).default({}),
});

export const PolicySchema = PolicyInputSchema.transform(policy => ({
  workload: policy.workload,
  environments: policy.environments,
  identity: policy.identity,
  secrets: unionSecrets(policy.secrets, policy.localOnlySecrets),
  localOnlySecrets: policy.localOnlySecrets,
  audiences: audiencesOf(policy.scopes),
  scopes: policy.scopes,
  dynamic: policy.dynamic,
  sharedFolder: policy.sharedFolder,
  environmentGrants: policy.environmentGrants,
}));

export type Policy = z.infer<typeof PolicySchema> & { aliases?: SecretAliases };
export type PolicyIdentity = z.infer<typeof PolicyIdentitySchema>;

/** The policy as STS applies it in one environment: the base grants plus that environment's. */
export function effectivePolicy(policy: Policy, environment: StsEnvironment): Policy {
  const { environmentGrants } = policy;
  if (Object.keys(environmentGrants).length === 0) return policy;
  const extra = environmentGrants[environment];
  const localOnlySecrets =
    extra?.localOnlySecrets === undefined
      ? policy.localOnlySecrets
      : [...(policy.localOnlySecrets ?? []), ...extra.localOnlySecrets];
  return {
    ...policy,
    audiences: [...new Set([...policy.audiences, ...(extra?.audiences ?? [])])],
    scopes: [...policy.scopes, ...(extra?.scopes ?? [])],
    secrets: mergeEnvironmentSecrets(policy.secrets, extra?.secrets, extra?.declaredSecrets) ?? [],
    ...(localOnlySecrets === undefined ? {} : { localOnlySecrets }),
    dynamic: [...policy.dynamic, ...(extra?.dynamic ?? [])],
    ...(extra?.aliases === undefined ? {} : { aliases: extra.aliases }),
    environmentGrants: {},
  };
}

export const CI_META_JANITOR_BUNDLE_EXCEPTION = [pinnedCiMetaJanitorPolicy()] as const;

/**
 * Every policy the loader admits by exact match alone: one whose events or ref no other policy may
 * use. A later exception is one more entry here, pinned to the whole policy; it must not widen an
 * existing entry.
 */
const PINNED_POLICIES: readonly PinnedPolicy[] = [
  ...GITHUB_PRODUCTION_REF_EXCEPTIONS,
  ...CI_META_JANITOR_BUNDLE_EXCEPTION,
  {
    ...KILO_ORG_CLOUD_REPOSITORY,
    workload: 'ci-kilo-mcp-release',
    environment: 'release-kilo-mcp',
    refs: [GITHUB_PRODUCTION_REF],
    requireRefProtected: true,
    jobWorkflowRefs: ['Kilo-Org/cloud/.github/workflows/kilo-mcp-release.yml@refs/heads/main'],
    callerWorkflowRefs: ['Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main'],
    events: CARVE_OUT_EVENTS,
    environments: ['production'],
    secrets: [],
    githubAppToken: KILO_MCP_RELEASE_APP_GRANT,
  },
];

export const PolicySnapshotEntrySchema = z.strictObject({
  workload: z.string(),
  environments: z.array(z.string()),
  identity: z.string(),
  secrets: z.array(z.string()),
  // Left out for a policy without token grants, and in a snapshot stored before grants existed.
  audiences: z.array(z.string()).default([]),
  scopes: z.array(z.string()).default([]),
  // Written only for a policy with dynamic grants, so an older reader parses the rest.
  dynamic: z.array(z.string()).optional(),
});

export const PolicySnapshotSchema = z.array(PolicySnapshotEntrySchema);

/**
 * One policy as `RefresherDO` stores it to diff the next policy change against, as STS applies it
 * in the refresher's environment: an environment's own grants appear merged into the lists, never
 * as a field, so a rollback's strict parser reads the entry. A policy without token grants leaves
 * out `audiences` and `scopes`, so its entry keeps the format of the version before token grants.
 */
export type PolicySnapshotEntry = z.input<typeof PolicySnapshotEntrySchema>;

function isWebhookPrReadGrant(policy: Policy, entry: GithubAppTokenGrant): boolean {
  return (
    isPinnedKwfGhRunnerIdentity(policy) &&
    policy.environments.length === 1 &&
    policy.environments[0] === 'production' &&
    matchesGithubAppGrant(entry, {
      installation: 'kwf-readonly',
      repositories: [KWF_GH_RUNNER_REPOSITORY],
      permissions: { contents: 'read', pull_requests: 'read' },
      maxPerHour: 60,
    })
  );
}

/**
 * Dynamic grants (design 6.3): at most one `cloudflare-deploy` and one `db-migration-lease`
 * entry, up to `GITHUB_APP_TOKEN_MAX_GRANTS_PER_POLICY` `github-app-token` entries,
 * lifetimes within each grant's ceiling, and each grant only for the identity it was built for.
 * `cloudflare-deploy` serves GitHub jobs.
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
  let seenChecks = false;
  let cloudOnOtherInstallation = false;
  for (const entry of appGrants) {
    if (
      appGrants.length === 2 &&
      isWebhookPrReadGrant(policy, entry) &&
      appGrants.some(grant => grant.installation === 'kilo-kwf-gh-runner')
    ) {
      continue;
    }
    // Only the separate checks token can share cloud with the default PR grant.
    if (isPublisherChecksGrant(policy, entry)) {
      if (seenChecks) problems.push('dynamic lists the publisher checks grant twice');
      seenChecks = true;
      continue;
    }
    const entryRepos = new Set(entry.repositories.map(repository => repository.toLowerCase()));
    for (const lower of entryRepos) {
      if (lower === 'kilo-org/cloud' && entry.installation !== 'kwf-publisher') {
        cloudOnOtherInstallation = true;
      }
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
  if (seenChecks && cloudOnOtherInstallation) {
    problems.push(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: repository Kilo-Org/cloud appears in more than one grant`
    );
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
  }
  return problems;
}

/**
 * True for a policy inside `Q71_DB_MIGRATION_LEASE_CARVE_OUT`: a Kilo-Org/cloud app migration
 * policy bound to `deploy-production.yml` (`production`) on `refs/heads/main`, accepting nothing
 * beyond `workflow_run`, `schedule`, and `workflow_dispatch`, and holding ONLY its
 * `db-migration-lease` grant.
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
  const operator = isDbOperatorLeaseTarget(entry.target);
  if (!operator) {
    if (
      entry.defaultStatementTimeoutMs !== undefined ||
      entry.maxStatementTimeoutMs !== undefined
    ) {
      problems.push(
        `dynamic ${DB_MIGRATION_LEASE_GRANT}: statement timeouts are only for an operator target`
      );
    }
  } else {
    if (
      entry.defaultStatementTimeoutMs !== undefined &&
      !isValidDbOperatorStatementTimeoutForTarget(
        entry.target,
        entry.defaultStatementTimeoutMs,
        entry.maxStatementTimeoutMs
      )
    ) {
      problems.push(
        `dynamic ${DB_MIGRATION_LEASE_GRANT}: defaultStatementTimeoutMs is above maxStatementTimeoutMs`
      );
    }
    if (
      identity.kind === 'github-oidc' &&
      (identity.events.length !== 1 || identity.events[0] !== 'workflow_dispatch')
    ) {
      problems.push(
        `a github-oidc policy with an operator ${DB_MIGRATION_LEASE_GRANT} target accepts only workflow_dispatch`
      );
    }
    if (identity.kind === 'github-oidc' && identity.jobWorkflowEvents !== undefined) {
      problems.push(
        `a github-oidc policy with an operator ${DB_MIGRATION_LEASE_GRANT} target cannot narrow jobWorkflowEvents`
      );
    }
  }
  return problems;
}

/**
 * A GitHub App installation-token grant serves a GitHub job bound to a protected GitHub environment
 * on `main`: the token can write where the App is installed, so the same main-only gate as every
 * deploy grant applies in every STS environment. A production ref exception that pins this grant
 * exactly (its workload, repository and ids, environment, ref, workflow file, events, secrets and
 * permissions) is the one way a policy off `main` holds it. A Vercel deployment or GCP workload
 * holds the grant read-only, in production alone (an installation token can write where the App is
 * installed, and a preview deployment runs any pull request's code), and names no run. The only
 * exceptions are the `kwf-publisher` GCP workload on `kwf-publisher` (capped to
 * `KWF_PUBLISHER_PERMISSION_CAPS`) and the `kwf-webhook` GCP workload on `kilo-kwf-gh-runner`
 * (capped to `Kilo-Org/cloud` with `actions` and `organization_self_hosted_runners` only);
 * `kwf-readonly` never holds a write on any identity. No other grant may hold a permission whose
 * write level can mint or grant a credential that outlives the one-hour token, and every list is
 * explicit (the schema refuses a wildcard).
 */
export function githubAppTokenProblems(policy: Policy, entry: GithubAppTokenGrant): string[] {
  const problems: string[] = [];
  const { identity } = policy;
  if (
    entry.installation === BOUNCER_INFRA_GITHUB_GRANT.installation &&
    (identity.kind !== 'github-oidc' ||
      githubAppTokenGrant(policy)?.installation !== BOUNCER_INFRA_GITHUB_GRANT.installation ||
      !isPinnedInfraPlanPolicy(policy, identity))
  ) {
    problems.push(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-infra-github requires a pinned bouncer infra plan`
    );
  }
  const isKwfPublisherGrant =
    entry.installation === 'kwf-publisher' && isPinnedKwfPublisherIdentity(policy);
  const isKwfGithubPublisherGrant =
    entry.installation === 'kwf-publisher' &&
    (isPinnedKwfDepsBumpIdentity(policy) ||
      (identity.kind === 'github-oidc' &&
        isPinnedKwfWarmImageBake(policy, identity) &&
        matchesGithubAppGrant(entry, KWF_WARM_IMAGE_BAKE.githubAppToken)));
  const isKwfReadonlyFleetGrant =
    entry.installation === 'kwf-readonly' && isPinnedKwfReadonlyFleetIdentity(policy);
  const isKwfGhRunnerGrant =
    entry.installation === 'kilo-kwf-gh-runner' && isPinnedKwfGhRunnerIdentity(policy);
  if (
    entry.installation === 'kwf-publisher' &&
    !isKwfPublisherGrant &&
    !isKwfGithubPublisherGrant
  ) {
    problems.push(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher is only for the ${KWF_PUBLISHER_WORKLOAD} gcp-oidc or ${KWF_DEPS_BUMP_WORKLOAD}/${KWF_WARM_IMAGE_BAKE.workload} github-oidc workloads`
    );
  }
  const isKilocodeReleaseCommitterGrant =
    entry.installation === 'kilo-release-committer' &&
    policy.environments.length === 1 &&
    policy.environments[0] === 'production' &&
    identity.kind === 'github-oidc' &&
    policy.workload === KILOCODE_RELEASE_COMMITTER_WORKLOAD &&
    identity.repository === KILOCODE_RELEASE_COMMITTER_REPOSITORY &&
    identity.repositoryId === KILOCODE_RELEASE_COMMITTER_REPOSITORY_ID &&
    identity.repositoryOwnerId === KILOCODE_RELEASE_COMMITTER_OWNER_ID &&
    identity.environment === KILOCODE_RELEASE_COMMITTER_ENVIRONMENT &&
    identity.jobWorkflowRefs?.length === 1 &&
    identity.jobWorkflowRefs[0] === KILOCODE_RELEASE_COMMITTER_WORKFLOW_REF &&
    identity.events?.length === 1 &&
    identity.events[0] === 'workflow_dispatch' &&
    identity.jobWorkflowEvents === undefined &&
    identity.callerWorkflowRefs === undefined &&
    identity.directWorkflow !== true;
  if (entry.installation === 'kilo-release-committer' && !isKilocodeReleaseCommitterGrant) {
    problems.push(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer is only for the ${KILOCODE_RELEASE_COMMITTER_WORKLOAD} github-oidc workload`
    );
  }
  if (entry.installation === 'kilo-release-committer') {
    if (
      entry.repositories.length !== 1 ||
      entry.repositories[0] !== KILOCODE_RELEASE_COMMITTER_REPOSITORY
    ) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer is limited to ${KILOCODE_RELEASE_COMMITTER_REPOSITORY}`
      );
    }
    for (const [name, level] of Object.entries(entry.permissions)) {
      if (name !== 'contents') {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer holds ${name} at no access only`
        );
      } else if (level !== 'write' && level !== 'read') {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-release-committer holds contents at write only`
        );
      }
    }
  }
  if (entry.installation === 'kilo-env-sync') {
    if (!isPinnedKiloEnvSyncPolicy(policy)) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-env-sync is only for production github-oidc policies running ${KILO_ENV_SYNC_WORKFLOW_REF} in ${KILO_ENV_SYNC_ENVIRONMENT} with callerWorkflowRefs`
      );
    }
    if (
      identity.kind === 'github-oidc' &&
      (entry.repositories.length !== 1 || entry.repositories[0] !== identity.repository)
    ) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-env-sync is limited to the policy's own repository (${identity.repository})`
      );
    }
    for (const [name, level] of Object.entries(entry.permissions)) {
      if (name !== 'actions_variables') {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-env-sync holds ${name} at no access only`
        );
      } else if (level !== 'write' && level !== 'read') {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-env-sync holds actions_variables at read or write only`
        );
      }
    }
  }
  if (entry.installation === 'kilo-kwf-gh-runner') {
    if (
      !isKwfGhRunnerGrant ||
      policy.environments.length !== 1 ||
      policy.environments[0] !== 'production'
    ) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner is only for the production ${KWF_GH_RUNNER_WORKLOAD} gcp-oidc workload`
      );
    }
    if (entry.repositories.length !== 1 || entry.repositories[0] !== KWF_GH_RUNNER_REPOSITORY) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner is limited to ${KWF_GH_RUNNER_REPOSITORY}`
      );
    }
    for (const [name, level] of Object.entries(entry.permissions)) {
      if (!KWF_GH_RUNNER_ALLOWED_PERMISSIONS.includes(name as GithubAppPermissionName)) {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner holds ${name} at no access only`
        );
      } else if (level !== 'read' && level !== 'write') {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: kilo-kwf-gh-runner holds ${name} at read or write only`
        );
      }
    }
  }
  const publisherChecks = isPublisherChecksGrant(policy, entry);
  if (entry.permissions.checks === 'write' && !publisherChecks) {
    problems.push(
      `dynamic ${GITHUB_APP_TOKEN_GRANT}: checks write requires the isolated production publisher grant on Kilo-Org/cloud`
    );
  }
  if (entry.installation === 'kwf-publisher' && !publisherChecks) {
    for (const [name, level] of Object.entries(entry.permissions)) {
      const cap = KWF_PUBLISHER_PERMISSION_CAPS[name as GithubAppPermissionName];
      if (cap === undefined || (level === 'write' && cap !== 'write')) {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher holds ${name} at ${cap ?? 'no access'} only`
        );
      }
    }
    if (entry.permissions.workflows === 'write') {
      for (const repository of entry.repositories) {
        if (!KWF_PUBLISHER_WORKFLOWS_WRITE_REPOS.includes(repository)) {
          problems.push(
            `dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-publisher holds workflows at write only on ${KWF_PUBLISHER_WORKFLOWS_WRITE_REPOS.join(', ')}`
          );
        }
      }
    }
  }
  if (isKwfGithubPublisherGrant) {
    if (entry.repositories.length !== 1 || entry.repositories[0] !== KWF_DEPS_BUMP_REPOSITORY) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: ${policy.workload} is limited to ${KWF_DEPS_BUMP_REPOSITORY}`
      );
    }
    for (const name of Object.keys(entry.permissions)) {
      if (name !== 'contents' && name !== 'pull_requests') {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: ${policy.workload} holds ${name} at no access only`
        );
      }
    }
    if (entry.maxPerHour > KWF_DEPS_BUMP_MAX_PER_HOUR_CEILING) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: ${policy.workload} allows at most ${String(KWF_DEPS_BUMP_MAX_PER_HOUR_CEILING)} mints per hour`
      );
    }
    if (entry.maxPerRun !== undefined) {
      problems.push(`dynamic ${GITHUB_APP_TOKEN_GRANT}: ${policy.workload} must not set maxPerRun`);
    }
  }
  if (
    entry.installation === 'kwf-readonly' &&
    identity.kind !== 'vercel-oidc' &&
    identity.kind !== 'gcp-oidc'
  ) {
    for (const [name, level] of Object.entries(entry.permissions)) {
      if (level === 'write') {
        problems.push(`dynamic ${GITHUB_APP_TOKEN_GRANT}: kwf-readonly holds ${name} at read only`);
      }
    }
  }
  if (identity.kind === 'vercel-oidc' || identity.kind === 'gcp-oidc') {
    if (
      identity.kind === 'gcp-oidc' &&
      (policy.environments.length !== 1 || policy.environments[0] !== 'production')
    ) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: a gcp-oidc policy is served in production only`
      );
    }
    if (entry.maxPerRun !== undefined) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: a ${identity.kind} policy names no run, so it cannot set maxPerRun`
      );
    }
    const maxAllowedPerHour = isKwfReadonlyFleetGrant
      ? KWF_READONLY_FLEET_MAX_PER_HOUR_CEILING
      : isKwfPublisherGrant
        ? KWF_PUBLISHER_MAX_PER_HOUR_CEILING
        : isKwfGhRunnerGrant
          ? KWF_GH_RUNNER_MAX_PER_HOUR_CEILING
          : GITHUB_APP_TOKEN_READ_ONLY_MAX_PER_HOUR_CEILING;
    if (entry.maxPerHour > maxAllowedPerHour) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: a ${identity.kind} policy allows at most ${String(maxAllowedPerHour)} mints per hour`
      );
    }
    for (const [name, level] of Object.entries(entry.permissions)) {
      if (
        level === 'write' &&
        !publisherChecks &&
        !(
          isKwfPublisherGrant &&
          KWF_PUBLISHER_WRITE_PERMISSIONS.includes(name as GithubAppPermissionName)
        ) &&
        !(
          isKwfGhRunnerGrant &&
          KWF_GH_RUNNER_ALLOWED_PERMISSIONS.includes(name as GithubAppPermissionName)
        )
      ) {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: a ${identity.kind} policy holds ${name} at read only`
        );
      }
    }
  } else if (identity.kind !== 'github-oidc') {
    problems.push(
      `dynamic ${GITHUB_APP_TOKEN_GRANT} is only for a github-oidc, vercel-oidc, or gcp-oidc policy`
    );
  } else {
    if (identity.environment === undefined) {
      problems.push(
        `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} must bind identity.environment`
      );
    }
    if (
      (identity.refs.length !== 1 || identity.refs[0] !== GITHUB_PRODUCTION_REF) &&
      !matchesPinnedPolicy(policy, identity)
    ) {
      problems.push(
        `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} accepts only ${GITHUB_PRODUCTION_REF}`
      );
    }
    if (entry.maxPerHour > GITHUB_APP_TOKEN_MAX_PER_HOUR_CEILING) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: a github-oidc policy allows at most ${String(GITHUB_APP_TOKEN_MAX_PER_HOUR_CEILING)} mints per hour`
      );
    }
  }
  if (hasDuplicates(entry.repositories.map(repository => repository.toLowerCase()))) {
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
    !matchesPinnedPolicy(policy, identity) &&
    (identity.events.includes('workflow_run') ||
      Object.values(identity.jobWorkflowEvents ?? {}).some(events =>
        events.includes('workflow_run')
      ))
  ) {
    problems.push(
      `a github-oidc policy with dynamic ${GITHUB_APP_TOKEN_GRANT} cannot accept workflow_run`
    );
  }
  if ((identity.kind !== 'vercel-oidc' && identity.kind !== 'gcp-oidc') || isKwfPublisherGrant) {
    const permissions = entry.permissions;
    for (const [name, level] of Object.entries(permissions)) {
      if (
        level === 'write' &&
        FORBIDDEN_GITHUB_APP_WRITE_PERMISSIONS.includes(name as GithubAppPermissionName)
      ) {
        problems.push(
          `dynamic ${GITHUB_APP_TOKEN_GRANT}: permission ${name} at write can outlive the token`
        );
      }
    }
    // `workflows: write` can push a workflow that runs after the 1-hour token expires, so it is
    // admitted only for a direct workflow, a pinned caller, or an exactly pinned policy.
    if (
      permissions.workflows === 'write' &&
      identity.kind === 'github-oidc' &&
      identity.directWorkflow !== true &&
      identity.callerWorkflowRefs === undefined &&
      !matchesPinnedPolicy(policy, identity)
    ) {
      problems.push(
        `dynamic ${GITHUB_APP_TOKEN_GRANT}: permission workflows at write can outlive the token without directWorkflow, callerWorkflowRefs, or a pinned policy`
      );
    }
  }
  return problems;
}

const CUSTOM_DOMAIN_CLOUD_WORKFLOWS: Readonly<Record<string, string>> = {
  'ci-deploy-audit-relay': 'deploy-audit-relay.yml',
  'ci-deploy-internal-read-proxy': 'deploy-internal-read-proxy.yml',
  'ci-deploy-sts': 'deploy-sts.yml',
  'ci-deploy-uts': 'deploy-uts.yml',
  'ci-deploy-uts-feed': 'deploy-uts-feed.yml',
};
const CLOUDFLARE_CUSTOM_DOMAIN_ZONE = 'kiloapps.io';
/**
 * Shared-zone Custom Domains carry zone-wide Workers Routes Write, so each UTS workload caps its
 * TTL to the budget its deploy workflow enforces, whatever route patterns the grant declares for
 * audit. `deploy-uts.yml` bounds every post-mint step to a 9-minute total, so 15 minutes leaves
 * room for token creation and verification. `deploy-uts-feed.yml` bounds the whole deploy job to
 * 25 minutes, so a 25-minute TTL cannot expire before that timeout ends the job: the token is
 * minted after the job starts.
 */
const CUSTOM_DOMAIN_TTL_CAPS: Readonly<Record<string, number>> = {
  'ci-deploy-uts': 900,
  'ci-deploy-uts-feed': 1500,
};
/**
 * Grants whose Cloudflare permission groups exist only at account scope (`Workers Containers
 * Write`, `Workers R2 Storage Write`) cap their TTL to the budget the sole allowed workflow job
 * enforces. `cloud-agent-runtime-publish.yml` bounds its `publish-sts` job to 45 minutes
 * (`timeout-minutes: 45`), so 2700 seconds covers the whole job: the token is minted after the
 * job starts. The derived R2 temporary S3 credentials keep their own 1-hour TTL
 * (`scripts/ci/r2-temp-credentials.sh`).
 */
const ACCOUNT_SCOPED_DEPLOY_TTL_CAPS: Readonly<Record<string, number>> = {
  'ci-deploy-cloud-runtime': 2700,
};
const CLOUDFLARE_STS_ZONE = 'kilo-sts.dev';
/** Only a pinned read-only infrastructure plan can name this zone. No deploy uses it. */
const CLOUDFLARE_PLAN_ONLY_ZONE = 'pinchbench.com';

/**
 * The reserved script-tag pins indexed both by tag and by script name, so non-owners are rejected
 * whichever side of the mapping they borrow and an owner's mapping can be held to its pin.
 */
export function reservedScriptTagIndex(pins: CloudflareDeployPins): {
  byTag: ReadonlyMap<string, { readonly script: string; readonly ownerWorkload: string }>;
  byScript: ReadonlyMap<string, { readonly tag: string; readonly ownerWorkload: string }>;
} {
  const byTag = new Map<string, { readonly script: string; readonly ownerWorkload: string }>();
  const byScript = new Map<string, { readonly tag: string; readonly ownerWorkload: string }>();
  for (const [tag, reserved] of Object.entries(pins.reservedScriptTags)) {
    byTag.set(tag, reserved);
    byScript.set(reserved.script, { tag, ownerWorkload: reserved.ownerWorkload });
  }
  return { byTag, byScript };
}

function matchesCustomDomainZones(
  policy: Policy,
  zones: readonly string[],
  pins: CloudflareDeployPins
): boolean {
  if (!matchesCustomDomainDeployIdentity(policy)) return false;
  const zoneName =
    policy.workload === 'ci-deploy-sts' ? CLOUDFLARE_STS_ZONE : CLOUDFLARE_CUSTOM_DOMAIN_ZONE;
  const zoneId = pins.namedZones[zoneName];
  return zoneId !== undefined && sameList(zones, [zoneId]);
}

function matchesCustomDomainDeployIdentity(policy: Policy): boolean {
  const { identity } = policy;
  if (
    identity.kind !== 'github-oidc' ||
    identity.repositoryOwnerId !== KILO_ORG_CLOUD_REPOSITORY.repositoryOwnerId ||
    identity.environment !== 'production' ||
    !sameList(policy.environments, ['production']) ||
    !sameList(identity.refs, [GITHUB_PRODUCTION_REF]) ||
    // Only the bouncer deploy runs as its own top-level workflow; it must say so (below).
    (policy.workload !== 'ci-deploy-bouncer' && identity.directWorkflow !== undefined) ||
    identity.jobWorkflowEvents !== undefined ||
    identity.legacySubject !== undefined ||
    identity.repoContextRef !== undefined
  ) {
    return false;
  }
  if (policy.workload === 'ci-deploy-bouncer') {
    return (
      identity.repository === BOUNCER_PLAN.repository &&
      identity.repositoryId === BOUNCER_PLAN.repositoryId &&
      identity.requireRefProtected === true &&
      identity.directWorkflow === true &&
      sameList(identity.jobWorkflowRefs, [BOUNCER_PLAN.workflowRef]) &&
      identity.callerWorkflowRefs === undefined &&
      sameList(identity.events, ['push', 'schedule']) &&
      sameList(policy.secrets, [
        'KWF_SLACK_ALERT_WEBHOOK_URL',
        'BOUNCER_DEPLOY_AXIOM_QUERY_TOKEN',
      ]) &&
      (policy.localOnlySecrets ?? []).length === 0
    );
  }
  return (
    Object.hasOwn(CUSTOM_DOMAIN_CLOUD_WORKFLOWS, policy.workload) &&
    identity.repository === KILO_ORG_CLOUD_REPOSITORY.repository &&
    identity.repositoryId === KILO_ORG_CLOUD_REPOSITORY.repositoryId &&
    sameList(identity.jobWorkflowRefs, [
      `Kilo-Org/cloud/.github/workflows/${CUSTOM_DOMAIN_CLOUD_WORKFLOWS[policy.workload]}@refs/heads/main`,
    ]) &&
    sameList(identity.callerWorkflowRefs ?? [], [
      'Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main',
      'Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main',
      'Kilo-Org/cloud/.github/workflows/worker-version-deploy.yml@refs/heads/main',
    ]) &&
    (sameList(identity.events, ['schedule', 'workflow_dispatch']) ||
      sameList(identity.events, ['workflow_run', 'schedule', 'workflow_dispatch']))
  );
}

/**
 * A Cloudflare deploy-token grant serves only a GitHub job bound to a protected GitHub environment
 * that runs on `refs/heads/main` alone: a deploy token reaches production Workers. Every group must
 * be one of `pins.allowedGroups` with the same scope, and none may administer tokens or members, by its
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
    if (identity.refs.some(ref => ref !== GITHUB_PRODUCTION_REF)) {
      problems.push(
        `a github-oidc policy with dynamic ${CLOUDFLARE_DEPLOY_GRANT} accepts only ${GITHUB_PRODUCTION_REF}`
      );
    }
  }
  const infraPlan = identity.kind === 'github-oidc' && isPinnedInfraPlanPolicy(policy, identity);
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
  const plan = policy.workload === BOUNCER_PLAN_WORKLOAD;
  if (
    !plan &&
    (entry.permissionSet === BOUNCER_PLAN_PERMISSION_SET ||
      entry.permissionGroups.some(group => group.scope === 'worker'))
  ) {
    problems.push(
      `The Worker read role and permission set are reserved for ${BOUNCER_PLAN_WORKLOAD}`
    );
  }
  const hasAccountWideScripts = entry.permissionGroups.some(
    group => group.id === pins.scriptsWriteGroupId && group.scope === 'account'
  );
  if (hasAccountWideScripts && entry.scriptTags === undefined) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: Workers Scripts Write requires scriptTags`);
  }
  if (
    entry.allowAllScripts === true &&
    (entry.scriptTags === undefined || (!plan && entry.intendedScripts.length < 2))
  ) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: allowAllScripts requires scriptTags for at least two Workers`
    );
  }
  if (Object.keys(pins.reservedScriptTags).length === 0) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: CLOUDFLARE_DEPLOY_PINS pins no reserved script tags`
    );
  }
  const reservedPins = reservedScriptTagIndex(pins);
  const { scriptTags } = entry;
  if (scriptTags !== undefined) {
    for (const [script, tag] of Object.entries(scriptTags)) {
      if (!plan && !entry.intendedScripts.includes(script)) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: scriptTags maps ${script}, which intendedScripts does not list`
        );
      }
      const reserved = reservedPins.byTag.get(tag);
      if (
        reserved !== undefined &&
        (policy.workload !== reserved.ownerWorkload || script !== reserved.script)
      ) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: scriptTags maps ${script} to the script tag of ${reserved.script}, which is reserved for ${reserved.ownerWorkload}`
        );
      }
      const reservedScript = reservedPins.byScript.get(script);
      if (reservedScript !== undefined && policy.workload !== reservedScript.ownerWorkload) {
        problems.push(
          `workload ${policy.workload} maps the ${script} script tag; only ${reservedScript.ownerWorkload} may`
        );
      }
    }
    const tags = Object.values(scriptTags);
    if (new Set(tags).size !== tags.length) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: scriptTags maps two Workers to one script tag`
      );
    }
    if (
      tags.length === 0 ||
      entry.intendedScripts.some(script => !Object.hasOwn(scriptTags, script))
    ) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: scriptTags must map every Worker in intendedScripts`
      );
    }
    if (pins.perWorkerScriptsGroup.id === pins.scriptsWriteGroupId) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: the pins name one group as both the account-wide and the per-Worker script group`
      );
    }
  }
  // Each reserved owner's cloudflare-deploy grant must map its script to its pinned tag in lockstep.
  for (const [tag, reserved] of Object.entries(pins.reservedScriptTags)) {
    if (reserved.ownerWorkload !== policy.workload) continue;
    if (entry.scriptTags?.[reserved.script] !== tag) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: ${policy.workload} must map its reserved script ${reserved.script} to the reserved script tag ${tag}`
      );
    }
  }
  if (entry.permissionGroupsByScript !== undefined) {
    // A per-script list may only narrow the base set: its key must name a script-tagged
    // Worker, and every id must be both pinned and already in the base groups. Mint can
    // only name a script the grant maps in `scriptTags`, so a narrowing key without a tag
    // could never be selected at mint; requiring the tag guarantees `selectedTags` is
    // present for every narrowed row, so the reaper reconstructs its fingerprint exactly.
    const baseGroupIds = new Set(entry.permissionGroups.map(group => group.id));
    for (const [script, groupIds] of Object.entries(entry.permissionGroupsByScript)) {
      if (!(entry.scriptTags !== undefined && Object.hasOwn(entry.scriptTags, script))) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permissionGroupsByScript names ${script}, which scriptTags does not list`
        );
      }
      if (hasDuplicates(groupIds)) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permissionGroupsByScript for ${script} lists a group twice`
        );
      }
      for (const groupId of groupIds) {
        if (!pins.allowedGroups.some(allowed => allowed.id === groupId)) {
          problems.push(
            `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permissionGroupsByScript for ${script} names group ${groupId}, which is not an allowed deploy group (CLOUDFLARE_DEPLOY_PINS)`
          );
        }
        if (!baseGroupIds.has(groupId)) {
          problems.push(
            `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permissionGroupsByScript for ${script} names group ${groupId}, which permissionGroups does not list`
          );
        }
      }
    }
  }
  const { zonesByScript } = entry;
  if (zonesByScript !== undefined) {
    for (const [script, zones] of Object.entries(zonesByScript)) {
      if (!(scriptTags !== undefined && Object.hasOwn(scriptTags, script))) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zonesByScript names ${script}, which scriptTags does not list`
        );
      }
      if (hasDuplicates(zones)) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zonesByScript for ${script} lists a zone twice`
        );
      }
      for (const zone of zones) {
        if (!entry.zones.includes(zone)) {
          problems.push(
            `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zonesByScript for ${script} names zone ${zone}, which zones does not list`
          );
        }
      }
    }
    const zoneGroupIds = entry.permissionGroups
      .filter(group => group.scope === 'zone')
      .map(group => group.id);
    const byScript = entry.permissionGroupsByScript;
    for (const script of Object.keys(scriptTags ?? {})) {
      const hasZoneGroup =
        byScript !== undefined && Object.hasOwn(byScript, script)
          ? zoneGroupIds.some(id => byScript[script].includes(id))
          : zoneGroupIds.length > 0;
      if (hasZoneGroup !== Object.hasOwn(zonesByScript, script)) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zonesByScript must map ${script} only if it has a zone-scoped permission group`
        );
      }
    }
  }
  if (hasDuplicates(entry.intendedRoutes)) {
    problems.push(`dynamic ${CLOUDFLARE_DEPLOY_GRANT}: intendedRoutes contains a duplicate`);
  }
  if (entry.intendedRoutesByScript === undefined) {
    if (entry.intendedScripts.length > 1 && entry.intendedRoutes.length > 0) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: multi-script grants with intendedRoutes require intendedRoutesByScript`
      );
    }
  } else {
    const mappedPatterns = new Set<string>();
    for (const [script, patterns] of Object.entries(entry.intendedRoutesByScript)) {
      if (entry.intendedScripts.length > 0 && !entry.intendedScripts.includes(script)) {
        problems.push(
          `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: intendedRoutesByScript names ${script}, which intendedScripts does not`
        );
      }
      // `intendedRoutes` stays the grant's whole route list, so the Workers Routes Write gate
      // below sees every tuple's pattern, and a tuple can only narrow a declared route.
      for (const pattern of patterns) {
        if (mappedPatterns.has(pattern)) {
          problems.push(
            `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: intendedRoutesByScript maps ${pattern} more than once`
          );
        }
        mappedPatterns.add(pattern);
        if (!entry.intendedRoutes.includes(pattern)) {
          problems.push(
            `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: intendedRoutesByScript for ${script} names ${pattern}, which intendedRoutes does not`
          );
        }
      }
    }
    if (entry.intendedRoutes.some(pattern => !mappedPatterns.has(pattern))) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: intendedRoutesByScript must map every intended route`
      );
    }
  }
  const customDomainMaxTtl = Object.hasOwn(CUSTOM_DOMAIN_TTL_CAPS, policy.workload)
    ? CUSTOM_DOMAIN_TTL_CAPS[policy.workload]
    : undefined;
  const customDomainWorkload = customDomainMaxTtl !== undefined;
  if (
    customDomainMaxTtl !== undefined &&
    entry.permissionGroups.some(group => group.id === CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID) &&
    entry.ttlSeconds > customDomainMaxTtl
  ) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: ${policy.workload} ttlSeconds is above ${customDomainMaxTtl}`
    );
  }
  const accountScopedMaxTtl = Object.hasOwn(ACCOUNT_SCOPED_DEPLOY_TTL_CAPS, policy.workload)
    ? ACCOUNT_SCOPED_DEPLOY_TTL_CAPS[policy.workload]
    : undefined;
  if (accountScopedMaxTtl !== undefined && entry.ttlSeconds > accountScopedMaxTtl) {
    problems.push(
      `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: ${policy.workload} ttlSeconds is above ${accountScopedMaxTtl}`
    );
  }
  for (const group of entry.permissionGroups) {
    if (
      group.id === CLOUDFLARE_WORKERS_ROUTES_WRITE_GROUP_ID &&
      (entry.intendedRoutes.length === 0 || customDomainWorkload) &&
      !matchesCustomDomainZones(policy, entry.zones, pins)
    ) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: Workers Routes Write requires zone patterns in intendedRoutes or a pinned Custom Domain workload and zone`
      );
    }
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
      !pins.allowedGroups.some(
        allowed =>
          allowed.id === group.id && allowed.scope === group.scope && allowed.name === group.name
      )
    ) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: permission group ${group.id} (${group.name}, ${group.scope}) is not an allowed deploy group (CLOUDFLARE_DEPLOY_PINS)`
      );
    }
  }
  const stsZoneId = pins.namedZones[CLOUDFLARE_STS_ZONE];
  const planOnlyZoneId = pins.namedZones[CLOUDFLARE_PLAN_ONLY_ZONE];
  for (const name of [CLOUDFLARE_STS_ZONE, CLOUDFLARE_PLAN_ONLY_ZONE]) {
    if (entry.zones.length > 0 && pins.namedZones[name] === undefined) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: CLOUDFLARE_DEPLOY_PINS pins no ${name} zone; cannot enforce its reservation`
      );
    }
  }
  for (const zone of entry.zones) {
    if (zone === planOnlyZoneId && !infraPlan) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zone ${zone} (${CLOUDFLARE_PLAN_ONLY_ZONE}) is reserved for infrastructure plans`
      );
    }
    if (
      stsZoneId !== undefined &&
      zone === stsZoneId &&
      !(policy.workload === 'ci-deploy-sts' && matchesCustomDomainDeployIdentity(policy)) &&
      !infraPlan
    ) {
      problems.push(
        `dynamic ${CLOUDFLARE_DEPLOY_GRANT}: zone ${stsZoneId} (${CLOUDFLARE_STS_ZONE}) is reserved for ci-deploy-sts`
      );
    }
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
 * Token grants: every scope registered. Audiences derive from the scopes at parse time, so no
 * scope can sit outside a listed audience and no audience can lack a scope. A reserved scope
 * (`STS_RESERVED_SCOPES`, today the canary's denied probe) and its audience are refused whatever
 * the registry says, so STS denies every request for one.
 */
function grantProblems(policy: Policy, registry: StsScopeRegistry): string[] {
  const problems: string[] = [];
  if (hasDuplicates(policy.scopes)) problems.push('scopes contains a duplicate');
  for (const scope of policy.scopes) {
    const audience = scopeAudience(scope);
    if (STS_RESERVED_SCOPES.includes(scope)) {
      problems.push(`scope ${scope} is reserved and no policy may grant it`);
    }
    if (!isRegisteredStsScope(audience, scope, registry)) {
      problems.push(`scope ${scope} is not in STS_SCOPE_REGISTRY`);
    }
    if (Object.hasOwn(STS_SCOPE_WORKLOADS, scope)) {
      const baseWorkloads: readonly string[] =
        STS_SCOPE_WORKLOADS[scope as keyof typeof STS_SCOPE_WORKLOADS];
      const localWorkloads =
        policy.environments.length === 1 &&
        policy.environments[0] === 'development' &&
        Object.hasOwn(STS_LOCAL_SCOPE_WORKLOADS, scope)
          ? STS_LOCAL_SCOPE_WORKLOADS[scope as keyof typeof STS_LOCAL_SCOPE_WORKLOADS]
          : [];
      const allowedWorkloads = [...baseWorkloads, ...localWorkloads];
      if (!allowedWorkloads.includes(policy.workload)) {
        problems.push(
          `scope ${scope} may only be granted to workloads ${allowedWorkloads.join(', ')}`
        );
      }
    }
    if (
      scope === UTS_BOT_TOKEN_MINT_SCOPE &&
      !UTS_BOT_TOKEN_MINT_WORKLOADS.includes(policy.workload)
    ) {
      problems.push(
        `scope ${scope} may only be granted to workloads ${UTS_BOT_TOKEN_MINT_WORKLOADS.join(', ')}`
      );
    }
    if (scope === UTS_TOKEN_EXCHANGE_STS_SCOPE) {
      const rules = utsExchangeRules(policy.workload);
      for (const environment of policy.environments) {
        if (!rules.some(rule => rule.environments.includes(environment))) {
          problems.push(
            `scope ${scope} requires a UTS exchange rule for workload ${policy.workload} in ${environment}`
          );
        }
      }
    }
    if (scope === UTS_WORK_GRANT_REVOKE_SCOPE) {
      const rules = utsExchangeRules(policy.workload);
      for (const environment of policy.environments) {
        if (
          !rules.some(
            rule => rule.source !== 'access_token' && rule.environments.includes(environment)
          )
        ) {
          problems.push(
            `scope ${scope} requires a UTS work-grant exchange rule for workload ${policy.workload} in ${environment}`
          );
        }
      }
    }
  }
  for (const audience of policy.audiences) {
    if (STS_RESERVED_SCOPES.some(scope => scopeAudience(scope) === audience)) {
      problems.push(`audience ${audience} is reserved and no policy may grant it`);
    }
    if (audience === policy.workload) {
      problems.push(`audience ${audience} is the workload itself`);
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
  // Q71b (Igor, 2026-11-27): the deploy-only policies of Q71_CLOUDFLARE_DEPLOY_CARVE_OUT may list
  // workflow_run with other events and grant production.
  // D53/M112: the secret-bundle policies of D53_M112_CI_BUNDLE_CARVE_OUT may too.
  const carvedOut =
    usesCloudflareDeployCarveOut(policy, identity) ||
    usesDbMigrationLeaseCarveOut(policy, identity) ||
    usesCiBundleCarveOut(policy, identity) ||
    matchesPinnedPolicy(policy, identity);
  // `issue_comment` is startable by anyone who can comment on a public pull request, so only the
  // pinned meta-janitor approval policy lists it; every other policy that lists it, in `events` or
  // in a `jobWorkflowEvents` override, fails to load.
  const listsIssueComment =
    identity.events.includes('issue_comment') ||
    Object.values(identity.jobWorkflowEvents ?? {}).some(events =>
      events.includes('issue_comment')
    );
  if (listsIssueComment && !matchesPinnedPolicy(policy, identity)) {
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
  const allowCrossRepoEnvSync = isPinnedKiloEnvSyncPolicy(policy);
  for (const entry of identity.jobWorkflowRefs) {
    if (
      !entry.startsWith(workflowPrefix) &&
      !(allowCrossRepoEnvSync && entry === KILO_ENV_SYNC_WORKFLOW_REF)
    ) {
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
    if (identity.repoContextRef !== undefined && identity.requireRefProtected !== true) {
      problems.push(
        'identity.repoContextRef requires identity.requireRefProtected: true on a production policy'
      );
    }
    if (
      (identity.repository === 'Kilo-Org/kilocode' ||
        identity.repository === 'Kilo-Org/kilocode-landing') &&
      identity.requireRefProtected !== true
    ) {
      problems.push(
        'a kilocode GitHub policy that grants production requires identity.requireRefProtected: true'
      );
    }
    const pinnedException = matchesPinnedPolicy(policy, identity);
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
  if (policy.identity.kind === 'vercel-oidc') {
    // A Vercel installation token sits in environmentGrants.production, never in the base grants
    // a local run would also serve.
    if (policy.dynamic.some(entry => entry.grant === GITHUB_APP_TOKEN_GRANT)) {
      problems.push(
        `a vercel-oidc policy grants dynamic ${GITHUB_APP_TOKEN_GRANT} only in environmentGrants.production`
      );
    }
  }
  for (const environment of STS_ENVIRONMENTS) {
    const grants = policy.environmentGrants[environment];
    if (grants === undefined) continue;
    if (!policy.environments.includes(environment)) {
      problems.push(
        `environmentGrants.${environment} names an environment the policy does not list`
      );
    }
    if (
      grants.audiences.length +
        grants.scopes.length +
        grants.secrets.length +
        grants.dynamic.length +
        (grants.localOnlySecrets?.length ?? 0) ===
        0 &&
      Object.keys(grants.aliases ?? {}).length === 0
    ) {
      problems.push(`environmentGrants.${environment} grants nothing`);
    }
    for (const problem of appliedPolicyProblems(
      effectivePolicy(policy, environment),
      registry,
      pins
    )) {
      if (!problems.includes(problem)) problems.push(`${environment}: ${problem}`);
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
  const planEnvironment =
    policy.identity.kind === 'github-oidc' &&
    policy.identity.repositoryId === BOUNCER_PLAN.repositoryId &&
    policy.identity.environment === BOUNCER_PLAN.environment;
  if (
    (policy.workload === BOUNCER_PLAN_WORKLOAD || planEnvironment) &&
    !(
      policy.workload === BOUNCER_PLAN_WORKLOAD &&
      policy.identity.kind === 'github-oidc' &&
      isPinnedInfraPlanPolicy(policy, policy.identity)
    )
  ) {
    problems.push(`${BOUNCER_PLAN_WORKLOAD} requires the pinned read-only Bouncer plan`);
  }
  if (hasDuplicates(policy.environments)) problems.push('environments contains a duplicate');
  if (hasDuplicates(policy.secrets)) problems.push('secrets contains a duplicate');
  const distinctSecrets = new Set(policy.secrets);
  if (distinctSecrets.size > 256) {
    problems.push(
      `secrets holds ${String(distinctSecrets.size)} distinct names, above the 256 a bundle can carry`
    );
  }
  if (hasDuplicates(policy.localOnlySecrets ?? [])) {
    problems.push('localOnlySecrets contains a duplicate');
  }
  for (const name of policy.localOnlySecrets ?? []) {
    if (!policy.secrets.includes(name)) problems.push(`local-only secret ${name} is not granted`);
  }
  if (policy.workload === RESERVED_SHARED_FOLDER_WORKLOAD) {
    problems.push(
      `workload ${RESERVED_SHARED_FOLDER_WORKLOAD} is reserved: ${SHARED_FOLDER_PATH} is the shared group folder and no workload owns it`
    );
  }
  if (policy.sharedFolder !== undefined) {
    if (policy.identity.kind === 'github-oidc') {
      problems.push(
        `sharedFolder is refused for a github-oidc policy: ${SHARED_FOLDER_PATH} sits under /workloads, not /ci`
      );
    }
    if (!policy.workload.startsWith(SHARED_FOLDER_WORKLOAD_PREFIX)) {
      problems.push(
        `sharedFolder is refused for workload ${policy.workload}: only a ${SHARED_FOLDER_WORKLOAD_PREFIX}* workload may opt in`
      );
    }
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
  // A listed workload is pinned whatever it grants, so removing its grant cannot skip the pin. Any
  // other ci-infra-* workload may hold no Cloudflare grant.
  if (
    (INFRA_PLAN_POLICIES.some(pin => pin.workload === policy.workload) ||
      (policy.workload.startsWith('ci-infra-') && cloudflareDeployGrant(policy) !== undefined)) &&
    !(policy.identity.kind === 'github-oidc' && isPinnedInfraPlanPolicy(policy, policy.identity))
  ) {
    problems.push(
      `workload ${policy.workload}: an infra plan policy must match its pinned repository, GitHub environment, main-only refs, direct protected workflow, pinned events and secrets, read-only permission groups, and no extra grants`
    );
  }
  if (policy.workload === INFRA_DRIFT_OVERLAP.owner && !isPinnedBouncerDriftPolicy(policy)) {
    problems.push(
      `workload ${policy.workload}: the bouncer drift watch must match its pinned repository, GitHub environment, main-only ref, direct protected workflow, schedule event, Slack webhook secret, production environment, and no extra grants`
    );
  }
  if (policy.identity.kind === 'github-oidc') {
    problems.push(...githubProblems(policy, policy.identity));
  } else if (policy.workload.startsWith(GITHUB_WORKLOAD_PREFIX)) {
    // The name alone fixes the bundle folder, so a stored bundle can never move between `/ci` and
    // `/workloads` while its workload keeps its name.
    problems.push(`only a github-oidc workload is named ${GITHUB_WORKLOAD_PREFIX}<job>`);
  }
  if (
    policy.identity.kind === 'vercel-oidc' &&
    (policy.environments.length !== 1 || policy.environments[0] !== 'production')
  ) {
    problems.push('a vercel-oidc policy is served in production only');
  }
  return problems;
}
