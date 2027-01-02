import type {
  AutoRouter,
  BenchmarkConfig,
  BenchmarkPlatformModel,
  PolicySettingSource,
  ProductionTokenProfile,
} from '@kilocode/auto-routing-contracts';
import {
  parseStoredPolicyComputed,
  parseStoredPolicyOverrides,
  POLICY_SETTING_VALUE_DEFAULTS,
} from '@kilocode/auto-routing-contracts';
import { getConfigPolicyRow, getConfigRows, replaceConfig, type ConfigDeciderModelRow } from './db';

// Retain nullable legacy columns for rolling deploys, but never read saved efforts.
export function toDeciderModelRows(models: BenchmarkPlatformModel[]): ConfigDeciderModelRow[] {
  return models.map(m => ({
    model: m.id,
    variant: null,
    reasoning_effort: null,
  }));
}

export type ConfigPolicySourceRow = {
  router?: AutoRouter;
  accuracy_noise_band?: number;
  min_accuracy: number;
  production_token_profile?: ProductionTokenProfile | null;
  switch_horizon_turns?: number | null;
  // Stored JSON; entries that fail their key's schema are ignored on read.
  policy_overrides?: unknown;
  policy_computed?: unknown;
} | null;

export function mapConfigPolicyRow(configRow: ConfigPolicySourceRow): PolicySettingSource | null {
  if (configRow === null) return null;
  return {
    router: configRow.router ?? 'efficient',
    accuracyNoiseBand:
      configRow.accuracy_noise_band ?? POLICY_SETTING_VALUE_DEFAULTS.accuracyNoiseBand,
    minAccuracy: configRow.min_accuracy,
    productionTokenProfile: configRow.production_token_profile ?? null,
    switchHorizonTurns: configRow.switch_horizon_turns ?? null,
    policyOverrides: parseStoredPolicyOverrides(configRow.policy_overrides),
    policyComputed: parseStoredPolicyComputed(configRow.policy_computed),
  };
}

// Maps the three normalized config tables to the BenchmarkConfig contract.
// Null when no admin has saved a config yet — the worker never fabricates
// one, and runs cannot start until a config exists.
export function mapConfigRows(
  // The seven fixed policy columns are legacy: they are not read here, and the
  // effective value comes from the policy setting's fixed constant.
  configRow:
    | (ConfigPolicySourceRow & {
        benchmark_user_id: string | null;
        benchmark_org_id: string | null;
        updated_at: string;
        updated_by: string | null;
      })
    | null,
  classifierModels: string[],
  deciderModelRows: ConfigDeciderModelRow[]
): BenchmarkConfig | null {
  if (configRow === null) return null;
  const policy = mapConfigPolicyRow(configRow);
  const deciderModels = deciderModelRows.map(r => ({ id: r.model }));

  if (policy === null || classifierModels.length === 0 || deciderModels.length === 0) {
    return null;
  }

  return {
    ...policy,
    classifierModels,
    deciderModels,
    benchmarkUserId: configRow.benchmark_user_id,
    benchmarkOrgId: configRow.benchmark_org_id,
    updatedAt: configRow.updated_at,
    updatedBy: configRow.updated_by,
  };
}

export async function getBenchmarkConfig(
  db: D1Database,
  router: AutoRouter = 'efficient'
): Promise<BenchmarkConfig | null> {
  const { config, classifierModels, deciderModels } = await getConfigRows(db, router);
  return mapConfigRows(config, classifierModels, deciderModels);
}

// Benchmark config policy changes only through admin saves and system-optimal
// recomputation, so cache non-null policies per binding and router for a short
// TTL. Keyed by the binding object because one isolate can serve more than one
// D1 database in tests and workers.
const BENCHMARK_CONFIG_POLICY_CACHE_MAX_BINDINGS = 32;
const BENCHMARK_CONFIG_POLICY_CACHE_TTL_MS = 30_000;
type BenchmarkConfigPolicyCacheEntry = { policy: PolicySettingSource; expiresAt: number };
type BenchmarkConfigPolicyCacheBinding = {
  routers: Map<AutoRouter, BenchmarkConfigPolicyCacheEntry>;
};
const benchmarkConfigPolicyCache = new Map<D1Database, BenchmarkConfigPolicyCacheBinding>();
let benchmarkConfigPolicyCacheGeneration = 0;

/**
 * Drops cached benchmark config policies for one binding or router, or all
 * entries when omitted. Bumping the generation prevents in-flight reads that
 * started before the invalidation from caching stale policy data.
 */
export function invalidateBenchmarkConfigPolicyCache(db?: D1Database, router?: AutoRouter): void {
  benchmarkConfigPolicyCacheGeneration += 1;
  if (!db) {
    benchmarkConfigPolicyCache.clear();
    return;
  }
  if (router) {
    const binding = benchmarkConfigPolicyCache.get(db);
    if (!binding) return;
    binding.routers.delete(router);
    if (binding.routers.size === 0) benchmarkConfigPolicyCache.delete(db);
    return;
  }
  benchmarkConfigPolicyCache.delete(db);
}

function readCachedBenchmarkConfigPolicy(
  db: D1Database,
  router: AutoRouter
): PolicySettingSource | null {
  const binding = benchmarkConfigPolicyCache.get(db);
  if (!binding) return null;
  const cached = binding.routers.get(router);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    binding.routers.delete(router);
    if (binding.routers.size === 0) benchmarkConfigPolicyCache.delete(db);
    return null;
  }
  // Refresh binding recency so overflow evicts the least recently used binding.
  benchmarkConfigPolicyCache.delete(db);
  benchmarkConfigPolicyCache.set(db, binding);
  return cached.policy;
}

function cacheBenchmarkConfigPolicy(
  db: D1Database,
  router: AutoRouter,
  policy: PolicySettingSource
): void {
  let binding = benchmarkConfigPolicyCache.get(db);
  if (!binding) {
    if (benchmarkConfigPolicyCache.size >= BENCHMARK_CONFIG_POLICY_CACHE_MAX_BINDINGS) {
      const oldest = benchmarkConfigPolicyCache.keys().next().value;
      if (oldest !== undefined) benchmarkConfigPolicyCache.delete(oldest);
    }
    binding = { routers: new Map() };
  } else {
    benchmarkConfigPolicyCache.delete(db);
  }
  benchmarkConfigPolicyCache.set(db, binding);
  binding.routers.set(router, {
    policy,
    expiresAt: Date.now() + BENCHMARK_CONFIG_POLICY_CACHE_TTL_MS,
  });
}

/**
 * Policy-only config read with the same availability semantics as
 * {@link getBenchmarkConfig}: null unless config, classifier and decider rows
 * all exist for the router. Callers treat the returned object as read-only;
 * cache hits return the cached parsed policy directly.
 */
export async function getBenchmarkConfigPolicy(
  db: D1Database,
  router: AutoRouter = 'efficient'
): Promise<PolicySettingSource | null> {
  const cached = readCachedBenchmarkConfigPolicy(db, router);
  if (cached !== null) return cached;
  const generation = benchmarkConfigPolicyCacheGeneration;
  const policy = mapConfigPolicyRow(await getConfigPolicyRow(db, router));
  if (policy !== null && benchmarkConfigPolicyCacheGeneration === generation) {
    cacheBenchmarkConfigPolicy(db, router, policy);
  }
  return policy;
}

export async function saveBenchmarkConfig(
  db: D1Database,
  config: BenchmarkConfig,
  updatedBy: string | null
): Promise<BenchmarkConfig> {
  const updatedAt = new Date().toISOString();
  const stamped: BenchmarkConfig = { ...config, updatedAt, updatedBy };

  const deciderModelRows = toDeciderModelRows(config.deciderModels);

  try {
    const preservedPolicyComputed = await replaceConfig(
      db,
      {
        min_accuracy: config.minAccuracy,
        accuracy_noise_band: config.accuracyNoiseBand,
        production_token_profile: config.productionTokenProfile,
        switch_horizon_turns: config.switchHorizonTurns,
        benchmark_user_id: config.benchmarkUserId,
        benchmark_org_id: config.benchmarkOrgId,
        policy_overrides: config.policyOverrides ?? null,
        updated_at: updatedAt,
        updated_by: updatedBy,
      },
      config.classifierModels,
      deciderModelRows,
      config.router
    );

    // The computed map is server-owned: an admin save must not clear it.
    return { ...stamped, policyComputed: parseStoredPolicyComputed(preservedPolicyComputed) };
  } finally {
    invalidateBenchmarkConfigPolicyCache(db, config.router);
  }
}
