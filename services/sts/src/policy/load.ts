import {
  STS_ENVIRONMENTS,
  VERCEL_ISSUER_PREFIX,
  type StsEnvironment,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import { parse } from 'yaml';
import { z } from 'zod';
import {
  CLOUDFLARE_DEPLOY_PINS,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  FLY_OIDC_ISSUER_PREFIX,
  GCP_OIDC_ISSUER,
  GITHUB_OIDC_ISSUER,
  type CloudflareDeployPins,
} from '../constants';
import { sha256Base64Url } from '../crypto/hash';
import { normalizeDeployGrantCoverage } from '../deploy-tokens/grant-coverage';
import {
  CLOUDFLARE_DEPLOY_GRANT,
  CloudflareDeployGrantSchema,
  DB_MIGRATION_LEASE_GRANT,
  GITHUB_APP_TOKEN_GRANT,
  PolicySchema,
  bundleFolder,
  cloudflareDeployGrant,
  effectivePolicy,
  policyFileProblems,
  rawIssuerForPolicyDocument,
  reservedScriptTagIndex,
  type DynamicGrant,
  type Policy,
} from './schema';

/**
 * One policy as `RefresherDO` stores it to diff the next policy change against, as STS applies it
 * in the refresher's environment: an environment's own grants appear merged into the lists, never
 * as a field, so a rollback's strict parser reads the entry. A policy without token grants leaves
 * out `audiences` and `scopes`, so its entry keeps the format of the version before token grants.
 */
export type PolicySnapshotEntry = {
  workload: string;
  environments: string[];
  identity: string;
  secrets: string[];
  audiences?: string[];
  scopes?: string[];
  /**
   * One key per dynamic grant:
   * - `db-migration-lease:<target>:<ttlSeconds>:run<maxPerRun>:hour<maxPerHour>`, followed by
   *   `:defaultTimeout<ms>` and `:maxTimeout<ms>` when the grant sets them;
   * - `github-app-token:<installation>:<maxPerHour>:<repositories>:<permissions>`, with
   *   `+`-joined, sorted repository names and `+`-joined, sorted `name:level` permission pairs,
   *   followed by `:run<maxPerRun>` when the grant sets it;
   * - `cloudflare-deploy:<permissionSet>:<ttlSeconds>:<maxActive>:<maxPerHour>:<groups>:<zones>:<scripts>:<routes>`
   *   with each group's id, scope and name sorted by id, then the sorted zone ids, then the sorted
   *   `intendedScripts` and `intendedRoutes` as JSON arrays, followed by `:run<maxPerRun>` when the
   *   grant sets it, `:tags:<json>` (`[worker, tag]` pairs sorted by worker) when it maps
   *   `scriptTags`, `:allScripts` when it allows all scripts, then
   *   `:routesByScript:<json>` and `:groupsByScript:<json>` when those narrow routes or groups per
   *   script. Every field that changes what the policy grants or reviews moves the hash.
   * Absent when the policy has none, so the snapshot and its hash stay what a reader without
   * dynamic grants expects (a rollback to it then parses the stored snapshot).
   */
  dynamic?: string[];
};

function dynamicKey(entry: DynamicGrant): string {
  if (entry.grant === DB_MIGRATION_LEASE_GRANT) {
    const defaultTimeout =
      entry.defaultStatementTimeoutMs === undefined
        ? ''
        : `:defaultTimeout${entry.defaultStatementTimeoutMs}`;
    const maxTimeout =
      entry.maxStatementTimeoutMs === undefined ? '' : `:maxTimeout${entry.maxStatementTimeoutMs}`;
    return `${entry.grant}:${entry.target}:${entry.ttlSeconds}:run${entry.maxPerRun}:hour${entry.maxPerHour}${defaultTimeout}${maxTimeout}`;
  }
  if (entry.grant === GITHUB_APP_TOKEN_GRANT) {
    const repositories = [...entry.repositories].sort().join('+');
    const permissions = Object.entries(entry.permissions)
      .map(([name, level]) => `${name}:${level}`)
      .sort()
      .join('+');
    const perRun = entry.maxPerRun === undefined ? '' : `:run${entry.maxPerRun}`;
    return `${entry.grant}:${entry.installation}:${entry.maxPerHour}:${repositories}:${permissions}${perRun}`;
  }
  // The full canonical grant: an id swap, a renamed group, a scope or zone change and the review
  // lists all change what the policy grants or checks, so each moves the hash.
  const coverage = normalizeDeployGrantCoverage(entry);
  const groups = coverage.permissionGroups
    .map(([id, scope, name]) => `${id}:${scope}:${name}`)
    .join('+');
  const zones = coverage.zones.join('+');
  const perRun = entry.maxPerRun === undefined ? '' : `:run${entry.maxPerRun}`;
  const scripts = JSON.stringify(coverage.intendedScripts);
  const routes = JSON.stringify(coverage.intendedRoutes);
  const tags =
    coverage.scriptTags === undefined ? '' : `:tags:${JSON.stringify(coverage.scriptTags)}`;
  const allScripts = coverage.allowAllScripts ? ':allScripts' : '';
  const routesByScript =
    coverage.intendedRoutesByScript === undefined
      ? ''
      : `:routesByScript:${JSON.stringify(coverage.intendedRoutesByScript)}`;
  const groupsByScript =
    coverage.permissionGroupsByScript === undefined
      ? ''
      : `:groupsByScript:${JSON.stringify(coverage.permissionGroupsByScript)}`;
  const zonesByScript =
    coverage.zonesByScript === undefined
      ? ''
      : `:zonesByScript:${JSON.stringify(coverage.zonesByScript)}`;
  return `${entry.grant}:${entry.permissionSet}:${entry.ttlSeconds}:${entry.maxActive}:${entry.maxPerHour}:${groups}:${zones}:${scripts}:${routes}${perRun}${tags}${allScripts}${routesByScript}${groupsByScript}${zonesByScript}`;
}

/** The verified token claims that select a policy without parsing every sibling policy. */
export type IssuerClaims = {
  sub?: string | null;
  org_id?: string | null;
  app_id?: string | null;
  owner_id?: string | null;
  project_id?: string | null;
  repository_owner_id?: string | null;
  repository_id?: string | null;
  environment?: string | null;
  /**
   * Undefined when the token has no `job_workflow_ref`, so a `directWorkflow` policy can fall
   * back to `workflow_ref`; null when the claim is present but not a string.
   */
  job_workflow_ref?: string | null;
  workflow_ref?: string | null;
};

/**
 * The loaded policies, each environment's view as STS applies it. `all` returns the files as
 * written, for identity matching only.
 */
export type PolicyIndex = {
  all(): Policy[];
  forEnvironment(environment: StsEnvironment): Policy[];
  /**
   * The parsed policies (as written, before environment merging) whose identity names
   * `issuer`. On the lazy shipped index only matching files are validated.
   */
  byIssuer(issuer: string): Policy[];
  /** Whether any raw policy document names `issuer`; never parses a policy file. */
  hasIssuer(issuer: string): boolean;
  /**
   * The parsed policies whose raw identity bindings match the verified token claims. Only the
   * candidate file(s) are validated, never every policy sharing the issuer.
   */
  byIssuerClaims(issuer: string, claims: IssuerClaims): Policy[];
  /** Whether any raw policy document binds this GitHub repository pair. Never parses a file. */
  matchedGithubRepository(repositoryOwnerId: string, repositoryId: string): boolean;
  has(workload: string): boolean;
  get(environment: StsEnvironment, workload: string): Policy | null;
  snapshot(environment: StsEnvironment): PolicySnapshotEntry[];
  aliasApprovals(environment: StsEnvironment): readonly string[];
  hash(environment: StsEnvironment): Promise<string>;
  /** Source folder and hash of the secret grants for a workload. */
  workloadHash(environment: StsEnvironment, workload: string): Promise<string>;
};

// Bundles sealed before strict interpolation handling, or before an approved alias blocked the
// same-name `/shared` fallback, must go through projection rather than the fast path. A bump
// re-projects every stored bundle on its next read even when its policy file did not change.
const BUNDLE_POLICY_VERSION = 2;

/** Precomputed token-grant membership for one effective policy: one set per list, built once. */
export type PolicyMembershipSets = {
  audiences: ReadonlySet<string>;
  scopes: ReadonlySet<string>;
};

const membershipSetsByPolicy = new WeakMap<Policy, PolicyMembershipSets>();

/**
 * The membership sets of `policy`, built once per policy object. Each environment view caches its
 * effective policies (`viewOf` below) and precomputes these sets when the view is built, so a
 * mint reuses them instead of allocating two sets per call; the signer still re-validates every
 * requested token against them on each mint.
 */
export function policyMembershipSets(policy: Policy): PolicyMembershipSets {
  let sets = membershipSetsByPolicy.get(policy);
  if (sets === undefined) {
    sets = { audiences: new Set(policy.audiences), scopes: new Set(policy.scopes) };
    membershipSetsByPolicy.set(policy, sets);
  }
  return sets;
}

/** Prefix kept outside the digest so BundleDO can verify the source even across policy edits. */
export function bundlePolicyHashPrefix(policy: Policy): string {
  return `${bundleFolder(policy).path}:`;
}

/**
 * The prefix of a group-bearing bundle's policy hash: the group tag sits before the legacy own
 * folder prefix, so a reader that knows only the legacy prefix refuses the row before it
 * decrypts anything and refills instead. Null for a policy without the opt-in.
 */
export function groupedBundlePolicyHashPrefix(policy: Policy): string | null {
  return policy.sharedFolder === undefined
    ? null
    : `group:${policy.sharedFolder}:${bundleFolder(policy).path}:`;
}

/** The policy hash a payload containing a group-derived value carries. */
export function taggedGroupBundlePolicyHash(policy: Policy, untaggedPolicyHash: string): string {
  const prefix = groupedBundlePolicyHashPrefix(policy);
  if (prefix === null) return untaggedPolicyHash;
  const digest = untaggedPolicyHash.slice(bundlePolicyHashPrefix(policy).length);
  return `${prefix}${digest}`;
}

/**
 * Whether a stored policy hash belongs to this policy: a legacy own-folder hash, or a
 * group-tagged hash for the policy's current group. A tagged hash for any other group, and a
 * tagged hash once the opt-in is gone, do not match.
 */
export function hasBundlePolicyPrefix(policy: Policy, policyHash: string): boolean {
  if (policyHash.startsWith(bundlePolicyHashPrefix(policy))) return true;
  const grouped = groupedBundlePolicyHashPrefix(policy);
  return grouped !== null && policyHash.startsWith(grouped);
}

function sortedList(values: readonly string[] | undefined): string {
  return [...(values ?? [])].sort().join(',');
}

function sortedAliases(aliases: Policy['aliases']): string[] | undefined {
  if (aliases === undefined || Object.keys(aliases).length === 0) return undefined;
  return Object.entries(aliases)
    .map(([name, target]) => `${name}:${target}`)
    .sort();
}

const identityDigests = new WeakMap<Policy, string>();
const mintIdentityDigests = new WeakMap<Policy, string>();

export async function policyIdentityDigest(policy: Policy): Promise<string> {
  const cached = identityDigests.get(policy);
  if (cached !== undefined) return cached;
  const digest = await sha256Base64Url(canonicalIdentity(policy, false));
  identityDigests.set(policy, digest);
  return digest;
}

/**
 * Service-token mint-fence digest: includes `requireRefProtected` so tightening protected-ref
 * enforcement immediately fences draining HTTP isolates on `TokenSignerDO.mint`, while leaving
 * `policyIdentityDigest` stable for live deploy-token / GitHub-app sweeps.
 */
export async function mintPolicyIdentityDigest(policy: Policy): Promise<string> {
  const cached = mintIdentityDigests.get(policy);
  if (cached !== undefined) return cached;
  const digest = await sha256Base64Url(canonicalIdentity(policy, true));
  mintIdentityDigests.set(policy, digest);
  return digest;
}

function canonicalIdentity(policy: Policy, includeRequireRefProtected = false): string {
  const identity = policy.identity;
  switch (identity.kind) {
    case 'worker-binding':
      return 'worker-binding';
    case 'fly-oidc':
      return `fly-oidc|${identity.org}|${identity.orgId}|${identity.app}|${identity.appId}`;
    case 'gcp-oidc':
      return `gcp-oidc|${identity.serviceAccountEmail}|${identity.subject}`;
    case 'github-oidc': {
      const overrides =
        identity.jobWorkflowEvents === undefined
          ? ''
          : `|workflow-events:${Object.entries(identity.jobWorkflowEvents)
              .map(([workflow, events]) => `${workflow}:${sortedList(events)}`)
              .sort()
              .join(';')}`;
      const repoContextRef =
        identity.repoContextRef === undefined
          ? ''
          : `|repo-context-ref:${identity.repoContextRef.callerWorkflowRef}`;
      const callerWorkflowRefs =
        identity.callerWorkflowRefs === undefined
          ? ''
          : `|caller-workflows:${sortedList(identity.callerWorkflowRefs)}`;
      // `requireRefProtected` is omitted from `policyIdentityDigest` so tightening it does not
      // revoke live deploy tokens on DeployTokenDO's sweep, but included in `mintPolicyIdentityDigest`
      // so TokenSignerDO fences draining isolates against a protected-ref tightening.
      const refProtected =
        includeRequireRefProtected && identity.requireRefProtected === true ? '|ref-protected' : '';
      return `github-oidc|${identity.repository}|${identity.repositoryId}|${identity.repositoryOwnerId}|${identity.environment ?? ''}|${sortedList(identity.refs)}|${sortedList(identity.jobWorkflowRefs)}|${sortedList(identity.events)}${identity.legacySubject === true ? '|legacy-subject' : ''}${identity.directWorkflow === true ? '|direct-workflow' : ''}${refProtected}${repoContextRef}${callerWorkflowRefs}${overrides}`;
    }
    case 'vercel-oidc':
      return `vercel-oidc|${identity.teamSlug}|${identity.teamId}|${identity.projectId}|${identity.projectName}|${sortedList(identity.environments)}`;
  }
}

/** The one binding-key formatter shared by parsed and raw policy loading paths. */
function bindingKeysFor(identity: object): string[] | null {
  const text = (key: string): string | null => {
    const value: unknown = Reflect.get(identity, key);
    return typeof value === 'string' ? value : null;
  };
  switch (text('kind')) {
    case 'worker-binding':
      return [];
    case 'fly-oidc': {
      const orgId = text('orgId');
      const appId = text('appId');
      return orgId !== null && appId !== null ? [`fly-oidc|${orgId}|${appId}`] : null;
    }
    case 'gcp-oidc': {
      const subject = text('subject');
      return subject !== null ? [`gcp-oidc|${subject}`] : null;
    }
    case 'github-oidc': {
      const ownerId = text('repositoryOwnerId');
      const repoId = text('repositoryId');
      const envRaw: unknown = Reflect.get(identity, 'environment');
      const env = envRaw === undefined ? '' : typeof envRaw === 'string' ? envRaw : null;
      const workflowsRaw: unknown = Reflect.get(identity, 'jobWorkflowRefs');
      if (
        ownerId === null ||
        repoId === null ||
        env === null ||
        !Array.isArray(workflowsRaw) ||
        !workflowsRaw.every((item): item is string => typeof item === 'string')
      ) {
        return null;
      }
      return workflowsRaw.map(workflow => `github-oidc|${ownerId}|${repoId}|${env}|${workflow}`);
    }
    case 'vercel-oidc': {
      const teamId = text('teamId');
      const projectId = text('projectId');
      return teamId !== null && projectId !== null ? [`vercel-oidc|${teamId}|${projectId}`] : null;
    }
    default:
      return null;
  }
}

/**
 * The keys under which a policy accepts a provider token; two policies with a common key would both
 * match one token, so loading refuses them. A GitHub policy has one key per workflow file: several
 * policies share a repository, each for its own environment and workflows.
 */
function bindingKeys(policy: Policy): string[] {
  return bindingKeysFor(policy.identity) ?? [];
}

/**
 * `scopeRegistry` is the registry token grants are checked against, and `cloudflareDeployPins` the
 * Cloudflare permission groups and zones deploy grants are checked against (default
 * `CLOUDFLARE_DEPLOY_PINS`); tests pass their own.
 */
export function parsePolicySources(sources: Record<string, string>): Record<string, unknown> {
  const documents: Record<string, unknown> = {};
  for (const [file, source] of Object.entries(sources)) {
    try {
      documents[file] = parse(source) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown parse error';
      throw new Error(`${file} is not valid YAML: ${detail}`);
    }
  }
  return documents;
}

export function loadPolicies(
  sources: Record<string, string>,
  options: {
    scopeRegistry?: StsScopeRegistry;
    cloudflareDeployPins?: CloudflareDeployPins;
    /** Validate every file (and the cross-file checks) at construction, as before. */
    lazy?: boolean;
  } = {}
): PolicyIndex {
  return loadPolicyDocuments(parsePolicySources(sources), options);
}

function rawString(record: object, key: string): string | null {
  const value: unknown = Reflect.get(record, key);
  return typeof value === 'string' ? value : null;
}

/**
 * Extracts identity binding keys directly from a raw policy document without Zod parsing.
 * Returns `null` when the identity block is structurally malformed so the caller falls back
 * to full per-file schema parsing and fails closed.
 */
function rawBindingKeys(document: object): string[] | null {
  const identity: unknown = Reflect.get(document, 'identity');
  if (typeof identity !== 'object' || identity === null || Array.isArray(identity)) return null;
  return bindingKeysFor(identity);
}

function issuerBindingKey(issuer: string, bindingKey: string): string {
  return `${issuer}\u0000${bindingKey}`;
}

function githubRepositoryKey(repositoryOwnerId: string, repositoryId: string): string {
  return `${repositoryOwnerId}\u0000${repositoryId}`;
}

/** The raw binding keys a verified token's claims select, matching `bindingKeysFor`. */
function bindingKeysForClaims(issuer: string, claims: IssuerClaims): string[] {
  const text = (key: keyof IssuerClaims): string | null => {
    const value = claims[key];
    return typeof value === 'string' ? value : null;
  };
  if (issuer === GITHUB_OIDC_ISSUER) {
    const ownerId = text('repository_owner_id');
    const repositoryId = text('repository_id');
    const environment =
      claims.environment === undefined || claims.environment === null ? '' : claims.environment;
    const jobWorkflowRef =
      claims.job_workflow_ref === undefined ? text('workflow_ref') : text('job_workflow_ref');
    if (ownerId === null || repositoryId === null || jobWorkflowRef === null) return [];
    return [`github-oidc|${ownerId}|${repositoryId}|${environment}|${jobWorkflowRef}`];
  }
  if (issuer === GCP_OIDC_ISSUER) {
    const subject = text('sub');
    return subject === null ? [] : [`gcp-oidc|${subject}`];
  }
  if (issuer.startsWith(FLY_OIDC_ISSUER_PREFIX)) {
    const orgId = text('org_id');
    const appId = text('app_id');
    return orgId === null || appId === null ? [] : [`fly-oidc|${orgId}|${appId}`];
  }
  if (issuer.startsWith(VERCEL_ISSUER_PREFIX)) {
    const teamId = text('owner_id');
    const projectId = text('project_id');
    return teamId === null || projectId === null ? [] : [`vercel-oidc|${teamId}|${projectId}`];
  }
  return [];
}

type RawPolicyIndex = {
  filesByIssuer: Map<string, string[]>;
  filesByIssuerBinding: Map<string, string[]>;
  githubRepositories: Set<string>;
};

type RawCloudflareDeployGrant = {
  maxActive: number;
  maxPerRun?: number;
  scriptTags?: Record<string, string>;
};

const RawCloudflareDeployGrantSchema = z.object({
  maxActive: CloudflareDeployGrantSchema.shape.maxActive,
  maxPerRun: CloudflareDeployGrantSchema.shape.maxPerRun,
  scriptTags: CloudflareDeployGrantSchema.shape.scriptTags,
});

/**
 * Reads a `cloudflare-deploy` dynamic grant from a raw policy document. Returns `undefined` when
 * the policy has none, or `null` when `dynamic` is malformed (triggering fail-closed full parse).
 */
function rawCloudflareDeployGrant(document: object): RawCloudflareDeployGrant | undefined | null {
  const dynamic: unknown = Reflect.get(document, 'dynamic');
  if (dynamic === undefined) return undefined;
  if (!Array.isArray(dynamic)) return null;
  let found: RawCloudflareDeployGrant | undefined;
  for (const entry of dynamic) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    if (Reflect.get(entry, 'grant') !== CLOUDFLARE_DEPLOY_GRANT) continue;
    if (found !== undefined) return null;
    const parsed = RawCloudflareDeployGrantSchema.safeParse(entry);
    if (!parsed.success) return null;
    found = {
      maxActive: parsed.data.maxActive,
      ...(parsed.data.maxPerRun !== undefined ? { maxPerRun: parsed.data.maxPerRun } : {}),
      ...(parsed.data.scriptTags !== undefined ? { scriptTags: parsed.data.scriptTags } : {}),
    };
  }
  return found;
}

export function loadPolicyDocuments(
  documentsByFile: Record<string, unknown>,
  options: {
    scopeRegistry?: StsScopeRegistry;
    cloudflareDeployPins?: CloudflareDeployPins;
    /**
     * Defer validation: `get`/`has`/`byIssuer` validate only the file they read, and
     * `all`/`snapshot`/`hash` (plus everything built on them) validate the rest, with
     * the cross-file checks, on first use. The shipped index uses this so a cold
     * isolate serving one workload never parses the other policies; the predeploy
     * test still loads every file eagerly.
     */
    lazy?: boolean;
  } = {}
): PolicyIndex {
  // One Cloudflare script tag names one Worker in the account: two policies mapping the same tag
  // would let either identity mint a token scoped to that script. The identity Workers' scripts
  // and their exact production tag values stay exclusive to their dedicated deploy policies, so no
  // other identity can mint for sts, uts, uts-feed, audit-relay, internal-read-proxy or cloud-agent-next. Both
  // ownership maps derive from the canonical pins so overrides apply on eager and lazy paths alike.
  const pins = options.cloudflareDeployPins ?? CLOUDFLARE_DEPLOY_PINS;
  const reservedPins = reservedScriptTagIndex(pins);
  const checkReservedOwnerLockstep = (
    workload: string,
    scriptTags: Readonly<Record<string, string>> | undefined
  ): void => {
    for (const [tag, reserved] of Object.entries(pins.reservedScriptTags)) {
      if (reserved.ownerWorkload !== workload) continue;
      if (scriptTags?.[reserved.script] !== tag) {
        throw new Error(
          `${workload} must map its reserved script ${reserved.script} to the reserved script tag ${tag}`
        );
      }
    }
  };
  const parsedByFile = new Map<string, Policy>();
  const policyForFile = (file: string): Policy => {
    const cached = parsedByFile.get(file);
    if (cached !== undefined) return cached;
    const parsed = PolicySchema.safeParse(documentsByFile[file]);
    if (!parsed.success) {
      throw new Error(`${file} does not match the policy schema: ${parsed.error.message}`);
    }
    const policy = parsed.data;
    const problems = policyFileProblems(
      policy,
      options.scopeRegistry,
      options.cloudflareDeployPins
    );
    if (problems.length > 0) {
      throw new Error(`${file} is invalid: ${problems.join('; ')}`);
    }
    if (file !== `${policy.workload}.yaml`) {
      throw new Error(`${file} must be named ${policy.workload}.yaml after its workload`);
    }
    parsedByFile.set(file, policy);
    return policy;
  };
  const policyForWorkload = (workload: string): Policy | null => {
    const file = `${workload}.yaml`;
    return Object.hasOwn(documentsByFile, file) ? policyForFile(file) : null;
  };
  let allPolicies: Policy[] | null = null;
  const ensureAll = (): Policy[] => {
    if (allPolicies !== null) return allPolicies;
    const policies: Policy[] = [];
    for (const file of Object.keys(documentsByFile)) policies.push(policyForFile(file));
    policies.sort((left, right) => left.workload.localeCompare(right.workload));

    const workloads = new Set<string>();
    const bindings = new Map<string, string>();
    for (const policy of policies) {
      if (workloads.has(policy.workload)) {
        throw new Error(`more than one policy file declares workload ${policy.workload}`);
      }
      workloads.add(policy.workload);
      for (const key of bindingKeys(policy)) {
        const existing = bindings.get(key);
        if (existing !== undefined) {
          throw new Error(`workloads ${existing} and ${policy.workload} declare the same identity`);
        }
        bindings.set(key, policy.workload);
      }
    }

    // Every unexpired deploy token counts against the environment's share. Per-run grants bound
    // simultaneous active runs (including resumed runs) by maxActive, so the reservation is
    // maxActive times maxPerRun. The hourly cap alone does not fit the production share.
    for (const environment of STS_ENVIRONMENTS) {
      const most = policies
        .filter(policy => policy.environments.includes(environment))
        .map(policy => cloudflareDeployGrant(policy))
        .reduce(
          (sum, grant) =>
            sum + (grant === undefined ? 0 : grant.maxActive * (grant.maxPerRun ?? 1)),
          0
        );
      if (most > DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING) {
        throw new Error(
          `the ${environment} cloudflare-deploy policies may hold ${String(most)} tokens at once, above the environment's share of ${String(DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING)}`
        );
      }
    }

    const tagOwners = new Map<string, string>();
    for (const policy of policies) {
      const grant = cloudflareDeployGrant(policy);
      if (grant !== undefined) checkReservedOwnerLockstep(policy.workload, grant.scriptTags);
      if (grant?.scriptTags === undefined) continue;
      for (const [script, tag] of Object.entries(grant.scriptTags)) {
        const dedicated = reservedPins.byScript.get(script);
        if (dedicated !== undefined && policy.workload !== dedicated.ownerWorkload) {
          throw new Error(
            `workload ${policy.workload} maps the ${script} script tag; only ${dedicated.ownerWorkload} may`
          );
        }
        const reserved = reservedPins.byTag.get(tag);
        if (reserved !== undefined && policy.workload !== reserved.ownerWorkload) {
          throw new Error(
            `workload ${policy.workload} maps a script tag value reserved for ${reserved.ownerWorkload}`
          );
        }
        const existing = tagOwners.get(tag);
        if (existing !== undefined && existing !== policy.workload) {
          throw new Error(
            `workloads ${existing} and ${policy.workload} map the same Cloudflare script tag`
          );
        }
        tagOwners.set(tag, policy.workload);
      }
    }

    allPolicies = policies;
    return policies;
  };
  /**
   * Enforces every cross-file invariant (unique workload & filename, unique identity bindings,
   * deploy-token account cap, dedicated script/tag owners, and unique script tags) eagerly over
   * the raw documents even in `lazy: true` mode — without Zod-parsing every file. Any document
   * with malformed cross-file structure falls back to `policyForFile(file)` and fails closed.
   */
  const verifyRawCrossFileInvariants = (): void => {
    const entries = Object.entries(documentsByFile).map(([file, document]) => {
      if (typeof document !== 'object' || document === null || Array.isArray(document)) {
        const parsed = policyForFile(file);
        return {
          workload: parsed.workload,
          environments: parsed.environments as readonly string[],
          keys: bindingKeys(parsed),
          deployGrant: cloudflareDeployGrant(parsed),
        };
      }
      const workload = rawString(document, 'workload');
      const envsRaw: unknown = Reflect.get(document, 'environments');
      const keys = rawBindingKeys(document);
      const deployGrant = rawCloudflareDeployGrant(document);
      if (
        workload === null ||
        file !== `${workload}.yaml` ||
        !Array.isArray(envsRaw) ||
        !envsRaw.every((item): item is string => typeof item === 'string') ||
        keys === null ||
        deployGrant === null
      ) {
        const parsed = policyForFile(file);
        return {
          workload: parsed.workload,
          environments: parsed.environments as readonly string[],
          keys: bindingKeys(parsed),
          deployGrant: cloudflareDeployGrant(parsed),
        };
      }
      return { workload, environments: envsRaw, keys, deployGrant };
    });
    entries.sort((left, right) => left.workload.localeCompare(right.workload));

    const workloads = new Set<string>();
    const bindings = new Map<string, string>();
    for (const entry of entries) {
      if (workloads.has(entry.workload)) {
        throw new Error(`more than one policy file declares workload ${entry.workload}`);
      }
      workloads.add(entry.workload);
      for (const key of entry.keys) {
        const existing = bindings.get(key);
        if (existing !== undefined) {
          throw new Error(`workloads ${existing} and ${entry.workload} declare the same identity`);
        }
        bindings.set(key, entry.workload);
      }
    }

    for (const environment of STS_ENVIRONMENTS) {
      const most = entries
        .filter(entry => entry.environments.includes(environment))
        .reduce(
          (sum, entry) =>
            sum +
            (entry.deployGrant === undefined
              ? 0
              : entry.deployGrant.maxActive * (entry.deployGrant.maxPerRun ?? 1)),
          0
        );
      if (most > DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING) {
        throw new Error(
          `the ${environment} cloudflare-deploy policies may hold ${String(most)} tokens at once, above the environment's share of ${String(DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING)}`
        );
      }
    }

    const tagOwners = new Map<string, string>();
    for (const entry of entries) {
      if (entry.deployGrant !== undefined) {
        checkReservedOwnerLockstep(entry.workload, entry.deployGrant.scriptTags);
      }
      const scriptTags = entry.deployGrant?.scriptTags;
      if (scriptTags === undefined) continue;
      for (const [script, tag] of Object.entries(scriptTags)) {
        const dedicated = reservedPins.byScript.get(script);
        if (dedicated !== undefined && entry.workload !== dedicated.ownerWorkload) {
          throw new Error(
            `workload ${entry.workload} maps the ${script} script tag; only ${dedicated.ownerWorkload} may`
          );
        }
        const reserved = reservedPins.byTag.get(tag);
        if (reserved !== undefined && entry.workload !== reserved.ownerWorkload) {
          throw new Error(
            `workload ${entry.workload} maps a script tag value reserved for ${reserved.ownerWorkload}`
          );
        }
        const existing = tagOwners.get(tag);
        if (existing !== undefined && existing !== entry.workload) {
          throw new Error(
            `workloads ${existing} and ${entry.workload} map the same Cloudflare script tag`
          );
        }
        tagOwners.set(tag, entry.workload);
      }
    }
  };
  if (options.lazy === true) verifyRawCrossFileInvariants();
  else ensureAll();

  const snapshotEntry = (policy: Policy): PolicySnapshotEntry => ({
    workload: policy.workload,
    environments: [...policy.environments].sort(),
    identity: canonicalIdentity(policy),
    secrets: [...policy.secrets].sort(),
    ...(policy.audiences.length > 0 ? { audiences: [...policy.audiences].sort() } : {}),
    ...(policy.scopes.length > 0 ? { scopes: [...policy.scopes].sort() } : {}),
    ...(policy.dynamic.length > 0 ? { dynamic: policy.dynamic.map(dynamicKey).sort() } : {}),
  });
  // Each environment's view merges one policy at a time on first lookup, so a cold
  // isolate serving one workload never merges (or parses) the rest. The full served
  // list is built only by a caller that needs every policy (`forEnvironment`, the
  // snapshot and hash paths).
  type EnvironmentView = {
    effectiveByWorkload: Map<string, Policy | null>;
    served?: Policy[];
    entries?: PolicySnapshotEntry[];
    aliases?: string[];
  };
  const views = new Map<StsEnvironment, EnvironmentView>();
  const viewOf = (environment: StsEnvironment): EnvironmentView => {
    const cached = views.get(environment);
    if (cached !== undefined) return cached;
    const view: EnvironmentView = { effectiveByWorkload: new Map() };
    views.set(environment, view);
    return view;
  };
  const effectiveFor = (environment: StsEnvironment, workload: string): Policy | null => {
    const view = viewOf(environment);
    if (view.effectiveByWorkload.has(workload)) {
      return view.effectiveByWorkload.get(workload) ?? null;
    }
    const base = policyForWorkload(workload);
    // Do not negative-cache unknown workload names: `policyForWorkload` is already O(1) via
    // `Object.hasOwn`, and caching arbitrary unknown strings would grow unboundedly.
    if (base === null) return null;
    const applied = base.environments.includes(environment)
      ? effectivePolicy(base, environment)
      : null;
    if (applied !== null) policyMembershipSets(applied);
    view.effectiveByWorkload.set(workload, applied);
    return applied;
  };
  const servedOf = (environment: StsEnvironment): Policy[] => {
    const view = viewOf(environment);
    if (view.served !== undefined) return view.served;
    const served = ensureAll()
      .map(policy => effectivePolicy(policy, environment))
      .filter(policy => policy.environments.includes(environment));
    // Precompute each served policy's grant membership sets with the view, so no mint against
    // this view allocates them.
    for (const policy of served) {
      policyMembershipSets(policy);
      view.effectiveByWorkload.set(policy.workload, policy);
    }
    view.served = served;
    return served;
  };
  const entriesOf = (environment: StsEnvironment): PolicySnapshotEntry[] => {
    const view = viewOf(environment);
    if (view.entries === undefined) {
      // Sorted by workload so the environment policy hash never depends on source file order.
      view.entries = servedOf(environment)
        .map(snapshotEntry)
        .sort((a, b) => (a.workload < b.workload ? -1 : a.workload > b.workload ? 1 : 0));
    }
    return view.entries;
  };

  const aliasApprovals = (environment: StsEnvironment): readonly string[] => {
    const view = viewOf(environment);
    if (view.aliases !== undefined) return view.aliases;
    const aliases: string[] = [];
    for (const policy of servedOf(environment)) {
      for (const [name, target] of Object.entries(policy.aliases ?? {})) {
        aliases.push(`${environment}:${policy.workload}:${name}->${target}`);
      }
    }
    view.aliases = aliases.sort();
    return view.aliases;
  };

  // Hashes are kept as strings, never promises, so no request awaits a digest another request
  // started (workerd ties a promise to the request that created it).
  const EMPTY_POLICIES: Policy[] = [];
  // Lazily indexed once from raw documents so warm issuer lookups are O(1) without scanning all
  // documents or caching attacker-controlled unknown issuers or token claims.
  let rawIndex: RawPolicyIndex | null = null;
  const rawPolicyIndex = (): RawPolicyIndex => {
    if (rawIndex !== null) return rawIndex;
    const filesByIssuer = new Map<string, string[]>();
    const filesByIssuerBinding = new Map<string, string[]>();
    const githubRepositories = new Set<string>();
    for (const [file, document] of Object.entries(documentsByFile)) {
      if (typeof document !== 'object' || document === null || Array.isArray(document)) {
        policyForFile(file);
        continue;
      }
      const issuer = rawIssuerForPolicyDocument(document);
      if (issuer !== null) {
        const bucket = filesByIssuer.get(issuer);
        if (bucket === undefined) filesByIssuer.set(issuer, [file]);
        else bucket.push(file);
      }
      const identity: unknown = Reflect.get(document, 'identity');
      if (
        typeof identity === 'object' &&
        identity !== null &&
        !Array.isArray(identity) &&
        Reflect.get(identity, 'kind') === 'github-oidc'
      ) {
        const ownerId = rawString(identity, 'repositoryOwnerId');
        const repositoryId = rawString(identity, 'repositoryId');
        if (ownerId !== null && repositoryId !== null) {
          githubRepositories.add(githubRepositoryKey(ownerId, repositoryId));
        }
      }
      const keys = rawBindingKeys(document);
      if (keys === null) {
        policyForFile(file);
        continue;
      }
      if (issuer === null) continue;
      for (const key of keys) {
        const bindingKey = issuerBindingKey(issuer, key);
        const bucket = filesByIssuerBinding.get(bindingKey);
        if (bucket === undefined) filesByIssuerBinding.set(bindingKey, [file]);
        else bucket.push(file);
      }
    }
    rawIndex = { filesByIssuer, filesByIssuerBinding, githubRepositories };
    return rawIndex;
  };
  const policiesByIssuer = new Map<string, Policy[]>();
  const policyHashes = new Map<StsEnvironment, string>();
  const workloadHashes = new Map<string, string>();
  return {
    all: () => ensureAll(),
    forEnvironment: environment => servedOf(environment),
    byIssuer: issuer => {
      const cached = policiesByIssuer.get(issuer);
      if (cached !== undefined) return cached;
      const files = rawPolicyIndex().filesByIssuer.get(issuer);
      if (files === undefined) return EMPTY_POLICIES;
      const matches = files
        .map(file => policyForFile(file))
        .sort((left, right) => left.workload.localeCompare(right.workload));
      policiesByIssuer.set(issuer, matches);
      return matches;
    },
    hasIssuer: issuer => rawPolicyIndex().filesByIssuer.has(issuer),
    byIssuerClaims: (issuer, claims) => {
      const index = rawPolicyIndex();
      if (!index.filesByIssuer.has(issuer)) return EMPTY_POLICIES;
      const files = new Set<string>();
      for (const key of bindingKeysForClaims(issuer, claims)) {
        const bucket = index.filesByIssuerBinding.get(issuerBindingKey(issuer, key));
        if (bucket !== undefined) for (const file of bucket) files.add(file);
      }
      if (files.size === 0) return EMPTY_POLICIES;
      return [...files]
        .map(file => policyForFile(file))
        .sort((left, right) => left.workload.localeCompare(right.workload));
    },
    matchedGithubRepository: (repositoryOwnerId, repositoryId) =>
      repositoryOwnerId.length > 0 &&
      repositoryId.length > 0 &&
      rawPolicyIndex().githubRepositories.has(githubRepositoryKey(repositoryOwnerId, repositoryId)),
    has: workload => policyForWorkload(workload) !== null,
    get: (environment, workload) => effectiveFor(environment, workload),
    snapshot: environment => entriesOf(environment),
    aliasApprovals,
    hash: async environment => {
      const cached = policyHashes.get(environment);
      if (cached !== undefined) return cached;
      const entries = entriesOf(environment);
      const served = servedOf(environment);
      // Hash source constraints without changing the persisted audit snapshot format.
      const aliases = aliasApprovals(environment);
      const localOnly = served.flatMap(policy =>
        (policy.localOnlySecrets ?? []).map(name => [policy.workload, name] as const)
      );
      const sharedFolders = served.flatMap(policy =>
        policy.sharedFolder === undefined ? [] : [[policy.workload, policy.sharedFolder] as const]
      );
      const hash = await sha256Base64Url(
        JSON.stringify(
          aliases.length === 0 && localOnly.length === 0 && sharedFolders.length === 0
            ? entries
            : {
                entries,
                aliases,
                ...(localOnly.length > 0 ? { localOnly: localOnly.sort() } : {}),
                ...(sharedFolders.length > 0 ? { sharedFolders: sharedFolders.sort() } : {}),
              }
        )
      );
      policyHashes.set(environment, hash);
      return hash;
    },
    workloadHash: async (environment, workload) => {
      const key = `${environment}|${workload}`;
      const cached = workloadHashes.get(key);
      if (cached !== undefined) return cached;
      const applied = effectiveFor(environment, workload);
      const secrets = [...(applied?.secrets ?? [])].sort();
      const hash = await sha256Base64Url(
        JSON.stringify({
          bundlePolicyVersion: BUNDLE_POLICY_VERSION,
          workload,
          secrets,
          aliases: sortedAliases(applied?.aliases),
          ...(applied?.localOnlySecrets?.length
            ? { localOnly: [...applied.localOnlySecrets].sort() }
            : {}),
          ...(applied?.sharedFolder === undefined ? {} : { sharedFolder: applied.sharedFolder }),
        })
      );
      const scopedHash = applied ? `${bundlePolicyHashPrefix(applied)}${hash}` : hash;
      workloadHashes.set(key, scopedHash);
      return scopedHash;
    },
  };
}
