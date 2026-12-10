import {
  STS_ENVIRONMENTS,
  type StsEnvironment,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import { parse } from 'yaml';
import { DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING, type CloudflareDeployPins } from '../constants';
import { sha256Base64Url } from '../crypto/hash';
import {
  DB_MIGRATION_LEASE_GRANT,
  GITHUB_APP_TOKEN_GRANT,
  PolicySchema,
  RegistrationSchema,
  bundleFolder,
  cloudflareDeployGrant,
  effectivePolicy,
  isRegistrationDocument,
  policyFileProblems,
  vercelEnvironmentKey,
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
   * grant sets it and `:tags:<json>` (`[worker, tag]` pairs sorted by worker) when it maps
   * `scriptTags`. Every field that changes what the policy grants or reviews moves the hash.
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
  return `${entry.grant}:${entry.permissionSet}:${entry.ttlSeconds}:${entry.maxActive}:${entry.maxPerHour}:${groups}:${zones}:${scripts}:${routes}${perRun}${tags}${allScripts}`;
}

/**
 * The loaded policies. The refresher uses the environment-wide view; Vercel staging requests use
 * the narrower view for the verified deployment target. `all` returns the files as written, for
 * identity matching only. A registration is absent from every read except `registered`.
 */
export type PolicyIndex = {
  all(): Policy[];
  forEnvironment(environment: StsEnvironment): Policy[];
  has(workload: string): boolean;
  get(environment: StsEnvironment, workload: string, vercelTarget?: string): Policy | null;
  snapshot(environment: StsEnvironment): PolicySnapshotEntry[];
  aliasApprovals(environment: StsEnvironment): readonly string[];
  hash(environment: StsEnvironment): Promise<string>;
  /** Source folder and hash of the secret grants for a workload or one of its Vercel targets. */
  workloadHash(
    environment: StsEnvironment,
    workload: string,
    vercelTarget?: string
  ): Promise<string>;
  registered(): readonly string[];
};

// Bundles sealed before strict interpolation handling, or before an approved alias blocked the
// same-name `/shared` fallback, must go through projection rather than the fast path. A bump
// re-projects every stored bundle on its next read even when its policy file did not change.
const BUNDLE_POLICY_VERSION = 2;

/** Prefix kept outside the digest so BundleDO can verify the source even across policy edits. */
export function bundlePolicyHashPrefix(policy: Policy): string {
  return `${bundleFolder(policy).path}:`;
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
      return `github-oidc|${identity.repository}|${identity.repositoryId}|${identity.repositoryOwnerId}|${identity.environment ?? ''}|${sortedList(identity.refs)}|${sortedList(identity.jobWorkflowRefs)}|${sortedList(identity.events)}${identity.legacySubject === true ? '|legacy-subject' : ''}${identity.directWorkflow === true ? '|direct-workflow' : ''}${repoContextRef}${callerWorkflowRefs}${overrides}`;
    }
    case 'vercel-oidc':
      return `vercel-oidc|${identity.teamSlug}|${identity.teamId}|${identity.projectId}|${identity.projectName}|${sortedList(identity.environments.map(vercelEnvironmentKey))}`;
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
export function loadPolicies(
  sources: Record<string, string>,
  options: {
    scopeRegistry?: StsScopeRegistry;
    cloudflareDeployPins?: CloudflareDeployPins;
  } = {}
): PolicyIndex {
  const policies: Policy[] = [];
  const registered: string[] = [];
  for (const [file, source] of Object.entries(sources)) {
    let document: unknown;
    try {
      document = parse(source);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown parse error';
      throw new Error(`${file} is not valid YAML: ${detail}`);
    }
    if (isRegistrationDocument(document)) {
      const registration = RegistrationSchema.safeParse(document);
      if (!registration.success) {
        throw new Error(
          `${file} does not match the registration schema: ${registration.error.message}`
        );
      }
      const { workload } = registration.data;
      if (file !== `${workload}.yaml`) {
        throw new Error(`${file} must be named ${workload}.yaml after its workload`);
      }
      registered.push(workload);
      continue;
    }
    const parsed = PolicySchema.safeParse(document);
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
    policies.push(policy);
  }
  policies.sort((left, right) => left.workload.localeCompare(right.workload));
  registered.sort((left, right) => left.localeCompare(right));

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
  for (const workload of registered) {
    if (workloads.has(workload)) {
      throw new Error(`more than one policy file declares workload ${workload}`);
    }
    workloads.add(workload);
  }

  // Every unexpired deploy token of an environment counts against its share of the account's
  // tokens. If every policy held its most at once (maxActive, times maxPerRun under per-run
  // limits), together they must still fit, so no deploy is refused with `account_limit` by
  // another workload's legitimate tokens.
  for (const environment of STS_ENVIRONMENTS) {
    const most = policies
      .filter(policy => policy.environments.includes(environment))
      .map(policy => cloudflareDeployGrant(policy))
      .reduce(
        (sum, grant) => sum + (grant === undefined ? 0 : grant.maxActive * (grant.maxPerRun ?? 1)),
        0
      );
    if (most > DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING) {
      throw new Error(
        `the ${environment} cloudflare-deploy policies may hold ${String(most)} tokens at once, above the environment's share of ${String(DEPLOY_TOKEN_ACCOUNT_MAX_OUTSTANDING)}`
      );
    }
  }

  // One Cloudflare script tag names one Worker in the one account every environment shares:
  // two policies mapping the same tag — in any environments — would let either identity mint
  // a token scoped to that script. The identity Workers' scripts and their exact production
  // tag values stay exclusive to their dedicated deploy policies, so no other identity (and
  // no staging policy borrowing a production tag under another name) can mint for sts, uts
  // or uts-feed.
  const DEDICATED_SCRIPT_OWNERS: Readonly<Record<string, string>> = {
    sts: 'ci-deploy-sts',
    uts: 'ci-deploy-uts',
    'uts-feed': 'ci-deploy-uts-feed',
  };
  const DEDICATED_TAG_OWNERS: Readonly<Record<string, string>> = {
    '1c85818c62ee49379f27b2592db9330a': 'ci-deploy-sts',
    b9f7077af4ae4addbe235d82385fe75f: 'ci-deploy-uts',
    '944c7e786101476f93d024c78517d17b': 'ci-deploy-uts-feed',
  };
  const tagOwners = new Map<string, string>();
  for (const policy of policies) {
    const grant = cloudflareDeployGrant(policy);
    if (grant?.scriptTags === undefined) continue;
    for (const [script, tag] of Object.entries(grant.scriptTags)) {
      const dedicated = DEDICATED_SCRIPT_OWNERS[script];
      if (dedicated !== undefined && policy.workload !== dedicated) {
        throw new Error(
          `workload ${policy.workload} maps the ${script} script tag; only ${dedicated} may`
        );
      }
      const reserved = DEDICATED_TAG_OWNERS[tag];
      if (reserved !== undefined && policy.workload !== reserved) {
        throw new Error(
          `workload ${policy.workload} maps a script tag value reserved for ${reserved}`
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

  const snapshotEntry = (
    policy: Policy,
    identity = canonicalIdentity(policy)
  ): PolicySnapshotEntry => ({
    workload: policy.workload,
    environments: [...policy.environments].sort(),
    identity,
    secrets: [...policy.secrets].sort(),
    ...(policy.audiences.length > 0 ? { audiences: [...policy.audiences].sort() } : {}),
    ...(policy.scopes.length > 0 ? { scopes: [...policy.scopes].sort() } : {}),
    ...(policy.dynamic.length > 0 ? { dynamic: policy.dynamic.map(dynamicKey).sort() } : {}),
  });
  const byWorkload = new Map(policies.map(policy => [policy.workload, policy]));
  const targetPolicies = new Map<string, Policy>();
  const stagingIdentities = new Map<string, string>();
  for (const policy of policies) {
    if (policy.identity.kind !== 'vercel-oidc' || !policy.environments.includes('staging'))
      continue;
    const grants = [];
    for (const key of Object.keys(policy.environmentGrants).sort()) {
      if (key === 'production') continue;
      const applied = effectivePolicy(policy, 'staging', key);
      targetPolicies.set(`${policy.workload}|${key}`, applied);
      grants.push([
        key,
        sortedList(applied.audiences),
        sortedList(applied.scopes),
        sortedList(applied.secrets),
      ]);
    }
    // Include the target assignment in the staging hash, even if the union is unchanged.
    stagingIdentities.set(
      policy.workload,
      `${canonicalIdentity(policy)}|target-grants:${JSON.stringify(grants)}`
    );
  }

  // Each environment's view is built once, on first use, so no request allocates a merged policy.
  type EnvironmentView = {
    served: Policy[];
    servedByWorkload: Map<string, Policy>;
    entries: PolicySnapshotEntry[];
    aliases?: string[];
  };
  const views = new Map<StsEnvironment, EnvironmentView>();
  const viewOf = (environment: StsEnvironment): EnvironmentView => {
    const cached = views.get(environment);
    if (cached !== undefined) return cached;
    const applied = policies.map(policy => effectivePolicy(policy, environment));
    const served = applied.filter(policy => policy.environments.includes(environment));
    const view = {
      served,
      servedByWorkload: new Map(served.map(policy => [policy.workload, policy])),
      // Keep the stored snapshot shape readable across STS versions.
      entries: applied.map(policy =>
        snapshotEntry(
          policy,
          environment === 'staging' ? stagingIdentities.get(policy.workload) : undefined
        )
      ),
    };
    views.set(environment, view);
    return view;
  };

  const aliasApprovals = (environment: StsEnvironment): readonly string[] => {
    const view = viewOf(environment);
    if (view.aliases !== undefined) return view.aliases;
    const aliases: string[] = [];
    for (const policy of view.served) {
      // The staging union serves the refresher, but grants nothing to a Vercel caller by itself.
      if (environment === 'staging' && policy.identity.kind === 'vercel-oidc') continue;
      for (const [name, target] of Object.entries(policy.aliases ?? {})) {
        aliases.push(`${environment}:${policy.workload}:${name}->${target}`);
      }
    }
    if (environment === 'staging') {
      for (const [key, policy] of targetPolicies) {
        const vercelTarget = key.slice(policy.workload.length + 1);
        for (const [name, target] of Object.entries(policy.aliases ?? {})) {
          aliases.push(`${environment}:${policy.workload}:${vercelTarget}:${name}->${target}`);
        }
      }
    }
    view.aliases = aliases.sort();
    return view.aliases;
  };

  // Hashes are kept as strings, never promises, so no request awaits a digest another request
  // started (workerd ties a promise to the request that created it).
  const policyHashes = new Map<StsEnvironment, string>();
  const workloadHashes = new Map<string, string>();
  return {
    all: () => policies,
    forEnvironment: environment => viewOf(environment).served,
    has: workload => byWorkload.has(workload),
    get: (environment, workload, vercelTarget) => {
      if (vercelTarget !== undefined) {
        return environment === 'staging'
          ? (targetPolicies.get(`${workload}|${vercelTarget}`) ?? null)
          : null;
      }
      return viewOf(environment).servedByWorkload.get(workload) ?? null;
    },
    snapshot: environment => viewOf(environment).entries,
    aliasApprovals,
    hash: async environment => {
      const cached = policyHashes.get(environment);
      if (cached !== undefined) return cached;
      const { entries, served } = viewOf(environment);
      // Hash source constraints without changing the persisted audit snapshot format.
      const aliases = aliasApprovals(environment);
      const localOnly = served.flatMap(policy =>
        (policy.localOnlySecrets ?? []).map(name => [policy.workload, name] as const)
      );
      const hash = await sha256Base64Url(
        JSON.stringify(
          aliases.length === 0 && localOnly.length === 0
            ? entries
            : { entries, aliases, ...(localOnly.length > 0 ? { localOnly: localOnly.sort() } : {}) }
        )
      );
      policyHashes.set(environment, hash);
      return hash;
    },
    workloadHash: async (environment, workload, vercelTarget) => {
      const key =
        vercelTarget === undefined
          ? `${environment}|${workload}`
          : `${environment}|${workload}|${vercelTarget}`;
      const cached = workloadHashes.get(key);
      if (cached !== undefined) return cached;
      const policy = byWorkload.get(workload);
      const applied =
        vercelTarget === undefined
          ? policy && effectivePolicy(policy, environment)
          : environment === 'staging'
            ? targetPolicies.get(`${workload}|${vercelTarget}`)
            : undefined;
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
        })
      );
      const scopedHash = applied ? `${bundlePolicyHashPrefix(applied)}${hash}` : hash;
      workloadHashes.set(key, scopedHash);
      return scopedHash;
    },
    registered: () => registered,
  };
}
