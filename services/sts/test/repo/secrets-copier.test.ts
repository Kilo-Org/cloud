import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { readAiAttributionSecret } from '../../../ai-attribution/src/secrets';
import {
  BINDINGS as benchmarkBindings,
  readAutoRoutingBenchmarkSecret,
} from '../../../auto-routing-benchmark/src/secrets';
import { stsBinding as benchmarkSts } from '../../../auto-routing-benchmark/src/test-support/sts-bundle';
import {
  BINDINGS as routingBindings,
  readAutoRoutingSecret,
} from '../../../auto-routing/src/secrets';
import { stsBinding as routingSts } from '../../../auto-routing/src/test-support/sts-bundle';
import { readCodeReviewInfraSecret } from '../../../code-review-infra/src/secrets';
import { readKiloclawBillingSecret } from '../../../kiloclaw-billing/src/secrets';
import { readScimSyncSecret } from '../../../scim-sync/src/secrets';
import { readSessionSyncSecret } from '../../../session-sync/src/secrets';
import {
  BINDINGS as exportBindings,
  readUserDataExportSecret,
} from '../../../user-data-export/src/secrets';
import { testSts as exportSts } from '../../../user-data-export/src/sts-test-fixture';
import { PolicySchema, type Policy } from '../../src/policy/schema';
import { repoRoot, SHARED_SECRET_NAMES, shippedPolicyDocuments } from './repo';
import { parseWorkerConfig } from './worker-configs';

/** No policy secret may carry an environment suffix (src/policy/schema.ts): the folder picks it. */
const ENVIRONMENT_SUFFIX = /_(PROD|PRODUCTION|STAGING|DEV|DEVELOPMENT)$/;

/**
 * Legacy Store items whose name is neither the binding's own nor its `_PROD` alias. Pin each
 * exact Store name by workload and STS lookup key.
 */
const STORE_NAME_ALIASES: Readonly<Record<string, string>> = {
  'kilo-ai-attribution|AI_ATTRIBUTION_ADMIN_SECRET': 'AI_ATTRIBUTION_ADMIN_SECRET_PROD',
};

/** One row of the copier table the PR body publishes. */
type CopierRow = {
  workload: string;
  /** The binding the Worker reads today, and the name the copier keeps or retires. */
  oldBinding: string;
  /** The Secrets Store `secret_name` behind that binding, or `—` for a plain Worker secret. */
  storeSecretName: string;
  /** The STS bundle name, which is also the Infisical key, and the path the copier copies into. */
  stsLookup: string;
  /** The entry services/sts/policy/<workload>.yaml grants. */
  policyEntry: string;
};

/**
 * Reads a config with Wrangler's own JSON, JSONC and TOML parser, the one a deploy uses. It lives
 * in this test file because wrangler's published types re-export from `@cloudflare/workers-utils`,
 * which wrangler does not ship, so type-aware lint sees the function as `error` typed everywhere
 * but `*.test.ts`.
 */
const readWorkerConfig = (path: string) =>
  parseWorkerConfig(path, experimental_readRawConfig({ config: join(repoRoot, path) }).rawConfig);

function shippedPolicies(): Map<string, Policy> {
  return new Map(
    shippedPolicyDocuments().map(({ document }) => {
      const policy = PolicySchema.parse(document);
      return [policy.workload, policy] as const;
    })
  );
}

/** The published table's path column: where the copier copies each value. */
const PUBLISHED_PATHS: Record<string, string> = {
  'session-sync|NEXTAUTH_SECRET': '/shared/NEXTAUTH_SECRET',
  'session-sync|SESSION_SYNC_SECRET': '/workloads/session-sync/SESSION_SYNC_SECRET',
  'user-data-export|NEXTAUTH_SECRET': '/shared/NEXTAUTH_SECRET',
  'user-data-export|R2_ACCESS_KEY_ID': '/workloads/user-data-export/R2_ACCESS_KEY_ID',
  'user-data-export|R2_SECRET_ACCESS_KEY': '/workloads/user-data-export/R2_SECRET_ACCESS_KEY',
  'kilo-code-review-worker|CODE_REVIEW_CALLBACK_TOKEN_SECRET':
    '/shared/CODE_REVIEW_CALLBACK_TOKEN_SECRET',
  'kilo-code-review-worker|CODE_REVIEW_WORKER_AUTH_TOKEN': '/shared/CODE_REVIEW_WORKER_AUTH_TOKEN',
  'kilo-ai-attribution|NEXTAUTH_SECRET': '/shared/NEXTAUTH_SECRET',
  'kilo-ai-attribution|AI_ATTRIBUTION_ADMIN_SECRET': '/shared/AI_ATTRIBUTION_ADMIN_SECRET',
  'auto-routing|OPENROUTER_API_KEY': '/shared/OPENROUTER_API_KEY',
  'auto-routing|O11Y_CF_AE_API_TOKEN': '/shared/O11Y_CF_AE_API_TOKEN',
  'auto-routing|NEXTAUTH_SECRET': '/shared/NEXTAUTH_SECRET',
  'auto-routing|AUTO_ROUTING_DECISION_SECRET': '/shared/AUTO_ROUTING_DECISION_SECRET',
  'auto-routing-benchmark|OPENROUTER_API_KEY': '/shared/OPENROUTER_API_KEY',
  'auto-routing-benchmark|BENCHMARK_CASE_CAPABILITY_SECRET':
    '/workloads/auto-routing-benchmark/BENCHMARK_CASE_CAPABILITY_SECRET',
  'cloudflare-scim-sync|WORKOS_API_KEY': '/workloads/cloudflare-scim-sync/WORKOS_API_KEY',
  'cloudflare-scim-sync|WORKOS_CLIENT_ID': '/workloads/cloudflare-scim-sync/WORKOS_CLIENT_ID',
  'kiloclaw-billing|INTERNAL_API_SECRET': '/shared/INTERNAL_API_SECRET',
};

/**
 * Proves one Worker's rows against the three sources the copier table claims to agree: the shipped
 * policy (its `secrets`), the reader (which binding serves each name) and the wrangler manifest
 * (which of those bindings is a Secrets Store secret, and under which `secret_name`).
 */
async function proveWorker<N extends string>(worker: {
  workload: string;
  configPath: string;
  /** The reader's own name union; a name outside it is a type error here, not a runtime failure. */
  names: readonly N[];
  additionalGrants?: readonly string[];
  /**
   * A name a deployment this one replaces still reads through the Secrets Store binding the
   * manifest keeps: the policy and the copier table keep both until that artifact leaves the
   * approved rollback set, but the current reader does not serve the name.
   */
  rollback?: readonly { name: string; binding: string }[];
  plainBindings?: Partial<Record<N, string>>;
  /**
   * Bindings the manifest keeps for a retired grant: the policy no longer grants the name and the
   * reader no longer serves it, but the Secrets Store item stays until its deletion pass.
   */
  retired?: readonly string[];
  /**
   * Retired store entries pinned in full (binding, store_id, secret_name), so a repointed binding
   * or store item fails here instead of passing by binding name alone.
   */
  retainedStoreEntries?: readonly {
    binding: string;
    store_id: string;
    secret_name: string;
  }[];
  read: (env: Record<string, string>, name: N) => Promise<string>;
}): Promise<CopierRow[]> {
  const policy = shippedPolicies().get(worker.workload);
  if (policy === undefined) throw new Error(`no shipped policy for ${worker.workload}`);
  expect([...policy.secrets].sort(), worker.workload).toEqual(
    [
      ...worker.names,
      ...(worker.additionalGrants ?? []),
      ...(worker.rollback ?? []).map(row => row.name),
    ].sort()
  );
  for (const name of worker.names) {
    expect(name, `${worker.workload}: ${name}`).toMatch(/^[A-Z][A-Z0-9_]*$/);
    expect(name, `${worker.workload}: ${name}`).not.toMatch(ENVIRONMENT_SUFFIX);
  }

  const { config } = readWorkerConfig(worker.configPath);
  const storeEntries = config.secrets_store_secrets ?? [];
  const candidates = [
    ...new Set([
      ...policy.secrets,
      ...storeEntries.map(entry => entry.binding),
      ...worker.names.map(name => worker.plainBindings?.[name] ?? name),
    ]),
  ];

  const rows: CopierRow[] = [];
  for (const name of worker.names) {
    // Reader ↔ manifest, behaviourally: a read answers only when the env carries the one binding
    // this name maps to, so exactly one candidate returns its own sentinel and every other read
    // fails closed.
    const sentinelFor = (binding: string) => `sentinel:${binding}`;
    const serving: string[] = [];
    for (const candidate of candidates) {
      const value = await worker.read({ [candidate]: sentinelFor(candidate) }, name).then(
        read => read,
        () => undefined
      );
      if (value === sentinelFor(candidate)) serving.push(candidate);
    }
    expect(serving, `${worker.workload}: ${name}`).toHaveLength(1);
    const binding = serving.at(0);
    if (binding === undefined) throw new Error(`no binding serves ${worker.workload}: ${name}`);

    const entry = storeEntries.find(candidate => candidate.binding === binding);
    // Manifest ↔ store name: a production block binds the live item, never a dev or staging copy.
    // The item's name is the binding's own name or its `_PROD` alias, or the one alias this table
    // names for it; the table records it verbatim.
    const alias = STORE_NAME_ALIASES[`${worker.workload}|${name}`];
    if (entry !== undefined && alias !== undefined) {
      expect(entry.secret_name, `${worker.workload}: ${name}`).toBe(alias);
    } else if (entry !== undefined) {
      expect([binding, `${binding}_PROD`], `${worker.workload}: ${name}`).toContain(
        entry.secret_name
      );
    } else {
      expect(binding, `${worker.workload}: ${name}`).toBe(worker.plainBindings?.[name] ?? name);
    }
    // Folder: a shared value lives in `/shared`, a Workload's own credential in its own folder.
    const shared = SHARED_SECRET_NAMES.includes(name);
    rows.push({
      workload: worker.workload,
      oldBinding: binding,
      storeSecretName: entry?.secret_name ?? '—',
      stsLookup: shared ? `/shared/${name}` : `/workloads/${worker.workload}/${name}`,
      policyEntry: name,
    });
  }

  for (const { name, binding } of worker.rollback ?? []) {
    const entry = storeEntries.find(candidate => candidate.binding === binding);
    if (entry === undefined) {
      throw new Error(`no store entry for ${worker.workload}: ${binding}`);
    }
    const alias = STORE_NAME_ALIASES[`${worker.workload}|${name}`];
    if (alias !== undefined) {
      expect(entry.secret_name, `${worker.workload}: ${name}`).toBe(alias);
    } else {
      expect([binding, `${binding}_PROD`], `${worker.workload}: ${name}`).toContain(
        entry.secret_name
      );
    }
    rows.push({
      workload: worker.workload,
      oldBinding: binding,
      storeSecretName: entry.secret_name,
      stsLookup: SHARED_SECRET_NAMES.includes(name)
        ? `/shared/${name}`
        : `/workloads/${worker.workload}/${name}`,
      policyEntry: name,
    });
  }

  // One-to-one: no two policy entries share a binding, and the manifest holds no Secrets Store
  // binding the reader does not serve.
  expect(new Set(rows.map(row => row.oldBinding)).size, worker.workload).toBe(rows.length);
  const retained = worker.retainedStoreEntries ?? [];
  for (const expected of retained) {
    expect(
      storeEntries.find(candidate => candidate.binding === expected.binding),
      `${worker.workload}: ${expected.binding}`
    ).toEqual(expected);
  }
  for (const entry of storeEntries) {
    if (worker.retired?.includes(entry.binding)) continue;
    if (retained.some(expected => expected.binding === entry.binding)) continue;
    expect(
      rows.map(row => row.oldBinding),
      `${worker.workload}: ${entry.binding}`
    ).toContain(entry.binding);
  }
  return rows;
}

describe('the secrets copier table for the Workers that read STS', () => {
  it('maps every policy secret to one binding and one store name in its wrangler manifest', async () => {
    const rows = [
      ...(await proveWorker({
        workload: 'session-sync',
        configPath: 'services/session-sync/wrangler.jsonc',
        names: ['NEXTAUTH_SECRET', 'SESSION_SYNC_SECRET'],
        // The erasure route stopped reading the shared internal secret (#13653); its Secrets
        // Store binding stays until the separate deletion pass.
        retired: ['INTERNAL_API_SECRET_PROD'],
        read: (env, name) => readSessionSyncSecret({ ...env, ENVIRONMENT: 'staging' }, name),
      })),
      ...(await proveWorker({
        workload: 'user-data-export',
        configPath: 'services/user-data-export/wrangler.jsonc',
        // Production pins admission and discovery to STS, so it reads no shared internal
        // secret; the reader keeps the name for its non-production arm.
        names: ['NEXTAUTH_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
        read: async (env, name) => {
          const value = env[exportBindings[name]];
          if (value === undefined) throw new Error('No matching manifest binding');
          return readUserDataExportSecret({ STS: exportSts({ [name]: value }) }, name);
        },
      })),
      ...(await proveWorker({
        workload: 'kilo-code-review-worker',
        configPath: 'services/code-review-infra/wrangler.jsonc',
        names: ['CODE_REVIEW_CALLBACK_TOKEN_SECRET', 'CODE_REVIEW_WORKER_AUTH_TOKEN'],
        plainBindings: {
          CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
          CODE_REVIEW_WORKER_AUTH_TOKEN: 'BACKEND_AUTH_TOKEN',
        },
        read: readCodeReviewInfraSecret,
      })),
      ...(await proveWorker({
        workload: 'kilo-ai-attribution',
        configPath: 'services/ai-attribution/wrangler.jsonc',
        names: ['NEXTAUTH_SECRET', 'AI_ATTRIBUTION_ADMIN_SECRET'],
        additionalGrants: ['ADMIN_SECRET'],
        read: (env, name) => readAiAttributionSecret({ ...env, ENVIRONMENT: 'development' }, name),
      })),
      ...(await proveWorker({
        workload: 'auto-routing',
        configPath: 'services/auto-routing/wrangler.jsonc',
        names: [
          'OPENROUTER_API_KEY',
          'O11Y_CF_AE_API_TOKEN',
          'NEXTAUTH_SECRET',
          'AUTO_ROUTING_DECISION_SECRET',
        ],
        // Production pins every sender edge to STS, so it reads no shared internal secret; the
        // store entry stays until the deletion pass and serves no read.
        retired: ['INTERNAL_API_SECRET_PROD'],
        // The production reader serves only the STS bundle. The manifest binding each name maps
        // to is the declared `BINDINGS` row, so the probe answers exactly one candidate.
        read: async (env, name) => {
          const value = env[routingBindings[name]];
          if (value === undefined) throw new Error('no matching manifest binding');
          return readAutoRoutingSecret({ STS: routingSts({ [name]: value }) }, name);
        },
      })),
      ...(await proveWorker({
        workload: 'auto-routing-benchmark',
        configPath: 'services/auto-routing-benchmark/wrangler.jsonc',
        names: ['OPENROUTER_API_KEY', 'BENCHMARK_CASE_CAPABILITY_SECRET'],
        // Production mints every bot token at UTS and pins BENCHMARK_BOT_MINT_SENDER_AUTH=sts,
        // so only the non-production legacy Web-mint arm reads the shared mint secret.
        // Production pins BENCHMARK_CASE_GATEWAY_AUTH=sts, so no production path reads the
        // shared internal secret either; only the non-production legacy gateway arm does.
        retainedStoreEntries: [
          {
            binding: 'INTERNAL_API_SECRET_PROD',
            store_id: '342a86d9e3a94da698e82d0c6e2a36f0',
            secret_name: 'INTERNAL_API_SECRET_PROD',
          },
          {
            binding: 'BOT_TOKEN_MINT_SECRET',
            store_id: '342a86d9e3a94da698e82d0c6e2a36f0',
            secret_name: 'BOT_TOKEN_MINT_SECRET',
          },
        ],
        // The production reader serves only the STS bundle. The manifest binding each name maps
        // to is the declared `BINDINGS` row, so the probe answers exactly one candidate.
        read: async (env, name) => {
          const value = env[benchmarkBindings[name]];
          if (value === undefined) throw new Error('no matching manifest binding');
          return readAutoRoutingBenchmarkSecret({ STS: benchmarkSts({ [name]: value }) }, name);
        },
      })),
      ...(await proveWorker({
        workload: 'cloudflare-scim-sync',
        configPath: 'services/scim-sync/wrangler.jsonc',
        names: ['WORKOS_API_KEY', 'WORKOS_CLIENT_ID'],
        retired: ['INTERNAL_API_SECRET'],
        read: (env, name) => readScimSyncSecret({ ...env, ENVIRONMENT: 'staging' }, name),
      })),
      ...(await proveWorker({
        workload: 'kiloclaw-billing',
        configPath: 'services/kiloclaw-billing/wrangler.jsonc',
        names: ['INTERNAL_API_SECRET'],
        read: readKiloclawBillingSecret,
      })),
    ];

    // No two rows name the same Worker binding, and every row is a policy entry the workload's
    // policy grants.
    const policies = shippedPolicies();
    expect(rows.map(row => `${row.workload}|${row.oldBinding}`)).toEqual([
      ...new Set(rows.map(row => `${row.workload}|${row.oldBinding}`)),
    ]);
    expect(rows).toHaveLength(2 + 3 + 2 + 2 + 4 + 2 + 2 + 1);
    for (const row of rows) {
      expect(policies.get(row.workload)?.secrets, row.workload).toContain(row.policyEntry);
    }
    // The published path column, made executable: the copier copies each value into exactly this
    // folder, so a row whose folder differs from the table is a documentation bug that would
    // misplace the value.
    expect(
      Object.fromEntries(rows.map(row => [`${row.workload}|${row.policyEntry}`, row.stsLookup]))
    ).toEqual(PUBLISHED_PATHS);
    // The plain-Worker-secret rows and the store rows both appear: the table's second column must
    // not claim a store item for a name the manifest does not bind one to.
    expect(rows.filter(row => row.storeSecretName === '—').map(row => row.policyEntry)).toEqual([
      'NEXTAUTH_SECRET',
      'R2_ACCESS_KEY_ID',
      'R2_SECRET_ACCESS_KEY',
      'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
      'CODE_REVIEW_WORKER_AUTH_TOKEN',
      'BENCHMARK_CASE_CAPABILITY_SECRET',
      'INTERNAL_API_SECRET',
    ]);
  });
});
