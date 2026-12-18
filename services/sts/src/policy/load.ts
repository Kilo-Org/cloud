import {
  STS_ENVIRONMENTS,
  type StsEnvironment,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import { parse } from 'yaml';
import {
  CLOUDFLARE_DEPLOY_PINS,
  DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING,
  GCP_OIDC_ISSUER,
  type CloudflareDeployPins,
} from '../constants';
import { sha256Base64Url } from '../crypto/hash';
import {
  DB_MIGRATION_LEASE_GRANT,
  GITHUB_APP_TOKEN_GRANT,
  PolicySchema,
  VERCEL_ISSUER_PREFIX,
  bundleFolder,
  cloudflareDeployGrant,
  effectivePolicy,
  policyFileProblems,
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
   * One `<grant>:<maxTtlSeconds>:<defaultTtlSeconds>:<maxActive>` per lease grant, and one
   * `cloudflare-deploy:<permissionSet>:<ttlSeconds>:<maxActive>:<maxPerHour>:<groups>:<zones>:<scripts>:<routes>`
   * with each group's id, scope and name sorted by id, then the sorted zone ids, then the sorted
   * `intendedScripts` and `intendedRoutes` as JSON arrays, followed by `:run<maxPerRun>` when the
   * grant sets it, `:tags:<json>` (`[worker, tag]` pairs sorted by worker) when it maps
   * `scriptTags`, and `:groupsByScript:<json>` (`[worker, group-id]` pairs sorted by worker,
   * each list sorted) when it narrows groups per script. Every field that changes what the
   * policy grants or reviews moves the hash.
   * Absent when the policy has none, so the snapshot and its hash stay what a reader without
   * leases expects (a rollback to it then parses the stored snapshot).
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
  const groups = [...entry.permissionGroups]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(group => `${group.id}:${group.scope}:${group.name}`)
    .join('+');
  const zones = [...entry.zones].sort().join('+');
  const perRun = entry.maxPerRun === undefined ? '' : `:run${entry.maxPerRun}`;
  const scripts = JSON.stringify([...entry.intendedScripts].sort());
  const routes = JSON.stringify([...entry.intendedRoutes].sort());
  const tags =
    entry.scriptTags === undefined
      ? ''
      : `:tags:${JSON.stringify(
          Object.entries(entry.scriptTags).sort(([left], [right]) => left.localeCompare(right))
        )}`;
  const allScripts = entry.allowAllScripts === true ? ':allScripts' : '';
  const routesByScript =
    entry.intendedRoutesByScript === undefined
      ? ''
      : `:routesByScript:${JSON.stringify(
          Object.entries(entry.intendedRoutesByScript)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([script, patterns]) => [script, [...patterns].sort()])
        )}`;
  const groupsByScript =
    entry.permissionGroupsByScript === undefined
      ? ''
      : `:groupsByScript:${JSON.stringify(
          Object.entries(entry.permissionGroupsByScript)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([script, groupIds]) => [script, [...groupIds].sort()])
        )}`;
  return `${entry.grant}:${entry.permissionSet}:${entry.ttlSeconds}:${entry.maxActive}:${entry.maxPerHour}:${groups}:${zones}:${scripts}:${routes}${perRun}${tags}${allScripts}${routesByScript}${groupsByScript}`;
}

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

export async function policyIdentityDigest(policy: Policy): Promise<string> {
  const cached = identityDigests.get(policy);
  if (cached !== undefined) return cached;
  const digest = await sha256Base64Url(canonicalIdentity(policy));
  identityDigests.set(policy, digest);
  return digest;
}

function canonicalIdentity(policy: Policy): string {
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
      // `requireRefProtected` is left out: it only narrows new attestations, and a digest change
      // would revoke every live deploy token minted under the policy (DeployTokenDO's sweep).
      return `github-oidc|${identity.repository}|${identity.repositoryId}|${identity.repositoryOwnerId}|${identity.environment ?? ''}|${sortedList(identity.refs)}|${sortedList(identity.jobWorkflowRefs)}|${sortedList(identity.events)}${identity.legacySubject === true ? '|legacy-subject' : ''}${identity.directWorkflow === true ? '|direct-workflow' : ''}${repoContextRef}${callerWorkflowRefs}${overrides}`;
    }
    case 'vercel-oidc':
      return `vercel-oidc|${identity.teamSlug}|${identity.teamId}|${identity.projectId}|${identity.projectName}|${sortedList(identity.environments)}`;
  }
}

/**
 * The keys under which a policy accepts a provider token; two policies with a common key would both
 * match one token, so loading refuses them. A GitHub policy has one key per workflow file: several
 * policies share a repository, each for its own environment and workflows.
 */
function bindingKeys(policy: Policy): string[] {
  const identity = policy.identity;
  switch (identity.kind) {
    case 'worker-binding':
      return [];
    case 'fly-oidc':
      return [`fly-oidc|${identity.orgId}|${identity.appId}`];
    case 'gcp-oidc':
      return [`gcp-oidc|${identity.subject}`];
    case 'github-oidc':
      return identity.jobWorkflowRefs.map(
        workflow =>
          `github-oidc|${identity.repositoryOwnerId}|${identity.repositoryId}|${identity.environment ?? ''}|${workflow}`
      );
    case 'vercel-oidc':
      return [`vercel-oidc|${identity.teamId}|${identity.projectId}`];
  }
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

const RAW_FLY_ISSUER_PREFIX = 'https://oidc.fly.io/';
const RAW_GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';

/**
 * The issuer a raw (unvalidated) policy document names, read from its identity fields
 * only. Returns null for a worker binding or a document whose identity cannot name an
 * issuer; the lazy `byIssuer` lookup then never selects it, and the eager paths still
 * reject the file. Equivalence with `issuerForPolicyIdentity` on every valid policy is
 * pinned by test/repo/policy-files.test.ts.
 */
function rawIssuerForDocument(document: unknown): string | null {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return null;
  const identity: unknown = Reflect.get(document, 'identity');
  if (typeof identity !== 'object' || identity === null || Array.isArray(identity)) return null;
  const kind: unknown = Reflect.get(identity, 'kind');
  switch (kind) {
    case 'worker-binding':
      return null;
    case 'fly-oidc': {
      const org: unknown = Reflect.get(identity, 'org');
      return typeof org === 'string' ? `${RAW_FLY_ISSUER_PREFIX}${org}` : null;
    }
    case 'github-oidc':
      return RAW_GITHUB_ISSUER;
    case 'gcp-oidc':
      return GCP_OIDC_ISSUER;
    case 'vercel-oidc': {
      const teamSlug: unknown = Reflect.get(identity, 'teamSlug');
      return typeof teamSlug === 'string' ? `${VERCEL_ISSUER_PREFIX}${teamSlug}` : null;
    }
    default:
      return null;
  }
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
  const kind = rawString(identity, 'kind');
  switch (kind) {
    case 'worker-binding':
      return [];
    case 'fly-oidc': {
      const orgId = rawString(identity, 'orgId');
      const appId = rawString(identity, 'appId');
      return orgId !== null && appId !== null ? [`fly-oidc|${orgId}|${appId}`] : null;
    }
    case 'gcp-oidc': {
      const subject = rawString(identity, 'subject');
      return subject !== null ? [`gcp-oidc|${subject}`] : null;
    }
    case 'github-oidc': {
      const ownerId = rawString(identity, 'repositoryOwnerId');
      const repoId = rawString(identity, 'repositoryId');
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
      const teamId = rawString(identity, 'teamId');
      const projectId = rawString(identity, 'projectId');
      return teamId !== null && projectId !== null ? [`vercel-oidc|${teamId}|${projectId}`] : null;
    }
    default:
      return null;
  }
}

type RawCloudflareDeployGrant = {
  maxActive: number;
  maxPerRun?: number;
  scriptTags?: Record<string, string>;
};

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
    if (Reflect.get(entry, 'grant') !== 'cloudflare-deploy') continue;
    if (found !== undefined) return null;
    const maxActive: unknown = Reflect.get(entry, 'maxActive');
    const maxPerRun: unknown = Reflect.get(entry, 'maxPerRun');
    const scriptTagsRaw: unknown = Reflect.get(entry, 'scriptTags');
    if (typeof maxActive !== 'number' || !Number.isInteger(maxActive) || maxActive < 1) return null;
    if (
      maxPerRun !== undefined &&
      (typeof maxPerRun !== 'number' || !Number.isInteger(maxPerRun) || maxPerRun < 1)
    ) {
      return null;
    }
    let scriptTags: Record<string, string> | undefined;
    if (scriptTagsRaw !== undefined) {
      if (
        typeof scriptTagsRaw !== 'object' ||
        scriptTagsRaw === null ||
        Array.isArray(scriptTagsRaw)
      ) {
        return null;
      }
      scriptTags = {};
      for (const [script, tag] of Object.entries(scriptTagsRaw)) {
        if (typeof tag !== 'string') return null;
        scriptTags[script] = tag;
      }
    }
    found = { maxActive, maxPerRun, scriptTags };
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
      view.entries = ensureAll()
        .map(policy => snapshotEntry(effectivePolicy(policy, environment)))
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
  // Lazily indexed once from raw documents so warm `byIssuer` lookups are O(1) without scanning
  // all documents or caching attacker-controlled unknown `iss` claims.
  let filesByIssuer: Map<string, string[]> | null = null;
  const policiesByIssuer = new Map<string, Policy[]>();
  const issuerFiles = (): Map<string, string[]> => {
    if (filesByIssuer !== null) return filesByIssuer;
    const index = new Map<string, string[]>();
    for (const [file, document] of Object.entries(documentsByFile)) {
      const issuer = rawIssuerForDocument(document);
      if (issuer === null) continue;
      const bucket = index.get(issuer);
      if (bucket === undefined) index.set(issuer, [file]);
      else bucket.push(file);
    }
    filesByIssuer = index;
    return index;
  };
  const policyHashes = new Map<StsEnvironment, string>();
  const workloadHashes = new Map<string, string>();
  return {
    all: () => ensureAll(),
    forEnvironment: environment => servedOf(environment),
    byIssuer: issuer => {
      const cached = policiesByIssuer.get(issuer);
      if (cached !== undefined) return cached;
      const files = issuerFiles().get(issuer);
      if (files === undefined) return EMPTY_POLICIES;
      const matches = files
        .map(file => policyForFile(file))
        .sort((left, right) => left.workload.localeCompare(right.workload));
      policiesByIssuer.set(issuer, matches);
      return matches;
    },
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
