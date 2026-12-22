import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  STS_UTS_WORKFLOW_GRANT_VERIFY,
  STS_UTS_WORKFLOW_TOKEN_MINT,
} from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { policyIndex } from '../../src/policy';
import {
  LocalWorkloadOverridesSchema,
  buildLocalWorkloads,
  localPolicySources,
  localScopeRegistry,
} from '../../src/policy/local';
import { loadPolicies } from '../../src/policy/load';
import { repoRoot, serviceRoot } from './repo';
import { parseWorkerConfig } from './worker-configs';

type DurableObjectBindings = readonly { name: string; class_name: string }[];

/**
 * Reads the deployed STS config with Wrangler's own parser. This helper lives in the test file
 * because wrangler's published types re-export from `@cloudflare/workers-utils`, which wrangler
 * does not ship, so type-aware lint sees the function as `error` typed everywhere but `*.test.ts`.
 */
const readWorkerConfig = (path: string) =>
  parseWorkerConfig(path, experimental_readRawConfig({ config: join(repoRoot, path) }).rawConfig);

/** The exported names of an entrypoint, in the two forms `src/local.ts` uses: re-export list and class. */
function exportedNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const match of source.matchAll(/export\s+(?:class|function|const|let|var)\s+([\w$]+)/g)) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/export(?!\s+type)\s*\{([^}]*)\}/g)) {
    for (const entry of match[1].split(',')) {
      const alias = entry.trim().split(/\s+as\s+/);
      const name = alias[alias.length - 1];
      if (name !== '') names.add(name);
    }
  }
  return names;
}

describe('local STS entrypoint', () => {
  const { config } = readWorkerConfig('services/sts/wrangler.jsonc');
  const exported = exportedNames(readFileSync(join(serviceRoot, 'src/local.ts'), 'utf8'));
  const blocks: Array<[string, DurableObjectBindings]> = [
    ['top level', config.durable_objects?.bindings ?? []],
    ...Object.entries(config.env ?? {}).map(([env, block]): [string, DurableObjectBindings] => [
      env,
      block.durable_objects?.bindings ?? [],
    ]),
  ];

  // Wrangler bundles this entrypoint for `wrangler dev --env local` and refuses to start when a
  // bound Durable Object class is not among its exports.
  it.each(blocks)('exports every Durable Object class the %s block binds', (_env, bindings) => {
    const missing = bindings
      .filter(binding => !exported.has(binding.class_name))
      .map(binding => `${binding.name} binds ${binding.class_name}`);
    expect(missing).toEqual([]);
  });
});

describe('local policies', () => {
  const overrides: unknown = JSON.parse(
    readFileSync(join(repoRoot, 'dev/local/auth/workloads.json'), 'utf8')
  );
  const workloads = buildLocalWorkloads(policyIndex.all(), overrides);

  // External OIDC policies (`github-oidc`, `gcp-oidc`) never run as local Workers, so the local
  // sources must never carry them or emit unused `/workloads/*` fixtures.
  it('serves no GitHub or GCP OIDC policy as a local workload', () => {
    const external = policyIndex
      .all()
      .filter(
        policy => policy.identity.kind === 'github-oidc' || policy.identity.kind === 'gcp-oidc'
      )
      .map(policy => policy.workload);
    expect(Object.keys(workloads).filter(workload => external.includes(workload))).toEqual([]);
  });
  it('loads every local policy and grants the local cloud-agent-next sandbox scopes', () => {
    const policies = loadPolicies(localPolicySources(workloads), {
      scopeRegistry: localScopeRegistry(LocalWorkloadOverridesSchema.parse(overrides)),
    });
    expect(policies.all().map(policy => policy.workload)).toEqual(
      Object.keys(workloads).sort((left, right) => left.localeCompare(right))
    );
    expect(workloads['cloud-agent-next']?.scopes).toEqual(
      expect.arrayContaining(['uts:sandbox-grant.issue', 'uts:sandbox-token.mint'])
    );
  });

  it('grants local Factory mint and Cloud Agent verification to separate workloads', () => {
    const policies = loadPolicies(localPolicySources(workloads), {
      scopeRegistry: localScopeRegistry(LocalWorkloadOverridesSchema.parse(overrides)),
    });
    const factory = policies.get('development', 'factory');
    const cloudAgent = policies.get('development', 'cloud-agent-next');
    expect(factory?.audiences).toEqual(['uts']);
    expect(factory?.scopes).toEqual([STS_UTS_WORKFLOW_TOKEN_MINT.scope]);
    expect(factory?.secrets).toEqual([]);
    expect(policies.get('production', 'factory')).toBeNull();
    expect(cloudAgent?.audiences).toContain('uts');
    expect(cloudAgent?.scopes).toContain(STS_UTS_WORKFLOW_GRANT_VERIFY.scope);
    expect(cloudAgent?.scopes).not.toContain(STS_UTS_WORKFLOW_TOKEN_MINT.scope);
  });

  // The loopback policy unions every environment's grants into one development worker-binding
  // identity, so the gateway's production-only auto-routing grants reach its local Worker too. The
  // owner rule is that only the ai-gateway workload holds them: deployed in production, on loopback
  // in development, and no other workload in either. The loopback check reads the effective
  // development policies, so a development environment grant to another workload also fails it.
  it.each(['auto-routing:decide', 'auto-routing:classify'])(
    'grants %s to ai-gateway alone, deployed and on loopback',
    scope => {
      const deployed = policyIndex
        .all()
        .filter(
          policy =>
            policy.scopes.includes(scope) ||
            Object.values(policy.environmentGrants).some(grant => grant?.scopes.includes(scope))
        );
      expect(deployed.map(policy => policy.workload)).toEqual(['ai-gateway']);
      expect(deployed[0]?.environmentGrants.production?.scopes).toContain(scope);
      expect(deployed[0]?.scopes).not.toContain(scope);

      const loopback = loadPolicies(localPolicySources(workloads), {
        scopeRegistry: localScopeRegistry(LocalWorkloadOverridesSchema.parse(overrides)),
      })
        .forEnvironment('development')
        .filter(policy => policy.scopes.includes(scope));
      expect(loopback.map(policy => policy.workload)).toEqual(['ai-gateway']);
      expect(loopback[0]?.environments).toEqual(['development']);
      expect(loopback[0]?.identity.kind).toBe('worker-binding');
    }
  );
});
