import * as z from 'zod';
import { ClassifierWinnerSchema, CLASSIFIER_WINNER_KV_KEY } from './benchmark';
import {
  CLASSIFIER_MODEL_CONFIG_KEY,
  MODEL_CAPABILITIES_KV_KEY,
  ModelCapabilitiesCacheRowSchema,
  type ModelCapabilitiesCacheRow,
} from './model-capabilities';
import { AUTO_ROUTERS, type AutoRouter } from './router';
import { RoutingTableSchema, routingTableKvKey } from './routing-table';
import { isConcreteModelId } from './virtual-auto-model';

export type RouterSnapshotPair = [model: string, variant: string];

export type RouterSnapshotRouterSummary = {
  tableVersion: string;
  models: number;
  pairs: RouterSnapshotPair[];
};

export type ResolvedRouterSnapshotVersion = {
  kv: Record<string, string>;
  classifierModel: string;
  classifierModelSource: typeof CLASSIFIER_MODEL_CONFIG_KEY | typeof CLASSIFIER_WINNER_KV_KEY;
  routers: Record<AutoRouter, RouterSnapshotRouterSummary>;
  tombstonedModels: string[];
  pairs: RouterSnapshotPair[];
};

export type ResolvedRouterSnapshot = {
  baseline: ResolvedRouterSnapshotVersion;
  candidate: ResolvedRouterSnapshotVersion;
  pairs: RouterSnapshotPair[];
};

const KvSchema = z.record(z.string(), z.string());
const SnapshotSchema = z.object({
  baseline: z.object({ kv: KvSchema }),
  candidate: z.object({ kv: KvSchema }),
});

function fail(message: string): never {
  throw new Error(message);
}

function parseJson(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return fail(`${label} is not valid JSON`);
  }
}

function sortPairs(pairs: Iterable<RouterSnapshotPair>): RouterSnapshotPair[] {
  const unique = new Map<string, RouterSnapshotPair>();
  for (const pair of pairs) unique.set(JSON.stringify(pair), pair);
  return [...unique.values()].sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
}

function variantLabel(
  variant: string | null | undefined,
  reasoningEffort: string | null | undefined
): string {
  if (variant != null) {
    if (variant.length === 0) fail('Invalid router variant');
    return `variant=${variant}`;
  }
  const effort = reasoningEffort ?? null;
  if (effort !== null && effort.length === 0) fail('Invalid legacy reasoning effort');
  return `effort=${effort ?? ''}`;
}

function candidatePair(
  model: string,
  variant: string | null | undefined,
  reasoningEffort: string | null | undefined
): RouterSnapshotPair {
  if (!isConcreteModelId(model) || model.includes(':') || !model.includes('/')) {
    fail('Routing table candidate is not an exact concrete model');
  }
  return [model, variantLabel(variant, reasoningEffort)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Every value the Worker could otherwise fetch from the benchmark origin or Postgres must be in
// the snapshot, so a decision can never degrade into an origin read. Both serving validation and
// benchmark freeze preflight consume this one resolver so they cannot drift.
function resolveVersion(version: 'baseline' | 'candidate', kv: Record<string, string>) {
  const capabilitiesRaw = kv[MODEL_CAPABILITIES_KV_KEY];
  if (capabilitiesRaw === undefined) fail(`${version}: ${MODEL_CAPABILITIES_KV_KEY} missing`);
  const capabilities = parseJson(capabilitiesRaw, `${version}: ${MODEL_CAPABILITIES_KV_KEY}`);
  if (!isRecord(capabilities)) fail(`${version}: ${MODEL_CAPABILITIES_KV_KEY} must be an object`);
  const capabilityRows = new Map<string, ModelCapabilitiesCacheRow>();
  for (const [id, row] of Object.entries(capabilities)) {
    if (id.length === 0) fail(`${version}: ${MODEL_CAPABILITIES_KV_KEY} has an empty model id`);
    const parsed = ModelCapabilitiesCacheRowSchema.safeParse(row);
    if (!parsed.success) fail(`${version}: ${MODEL_CAPABILITIES_KV_KEY} row ${id} is invalid`);
    capabilityRows.set(id, parsed.data);
  }

  const routers = {} as Record<AutoRouter, RouterSnapshotRouterSummary>;
  const tombstoned = new Set<string>();
  const versionPairs: RouterSnapshotPair[] = [];
  for (const router of AUTO_ROUTERS) {
    const key = routingTableKvKey(router);
    const raw = kv[key];
    if (raw === undefined) fail(`${version}: ${key} missing`);
    const table = RoutingTableSchema.safeParse(parseJson(raw, `${version}: ${key}`));
    if (!table.success) fail(`${version}: ${key} fails RoutingTableSchema`);
    const models = new Set<string>();
    const routerPairs: RouterSnapshotPair[] = [];
    for (const route of Object.values(table.data.routes)) {
      for (const candidate of route) {
        models.add(candidate.model);
        routerPairs.push(
          candidatePair(candidate.model, candidate.variant, candidate.reasoningEffort)
        );
      }
    }
    if (routerPairs.length === 0) fail('Frozen routing table has no concrete candidates');
    const missing = [...models].filter(id => !capabilityRows.has(id));
    if (missing.length > 0) {
      fail(`${version}: ${router} table models lack capability rows: ${missing.join(', ')}`);
    }
    for (const id of models) {
      if (capabilityRows.get(id)?.absent === true) tombstoned.add(id);
    }
    const pairs = sortPairs(routerPairs);
    versionPairs.push(...pairs);
    routers[router] = { tableVersion: table.data.version, models: models.size, pairs };
  }

  const winnerRaw = kv[CLASSIFIER_WINNER_KV_KEY];
  if (winnerRaw === undefined) fail(`${version}: ${CLASSIFIER_WINNER_KV_KEY} missing`);
  const winner = ClassifierWinnerSchema.safeParse(
    parseJson(winnerRaw, `${version}: ${CLASSIFIER_WINNER_KV_KEY}`)
  );
  if (!winner.success) fail(`${version}: ${CLASSIFIER_WINNER_KV_KEY} fails ClassifierWinnerSchema`);

  const override = kv[CLASSIFIER_MODEL_CONFIG_KEY]?.trim() || null;
  return {
    kv,
    classifierModel: override ?? winner.data.model,
    classifierModelSource:
      override === null ? CLASSIFIER_WINNER_KV_KEY : CLASSIFIER_MODEL_CONFIG_KEY,
    routers,
    tombstonedModels: [...tombstoned].sort(),
    pairs: sortPairs(versionPairs),
  } satisfies ResolvedRouterSnapshotVersion;
}

export function resolveRouterSnapshot(raw: unknown): ResolvedRouterSnapshot {
  const parsed = SnapshotSchema.safeParse(raw);
  if (!parsed.success) fail(`Snapshot is invalid: ${parsed.error.message}`);
  const baseline = resolveVersion('baseline', parsed.data.baseline.kv);
  const candidate = resolveVersion('candidate', parsed.data.candidate.kv);
  return {
    baseline,
    candidate,
    pairs: sortPairs([...baseline.pairs, ...candidate.pairs]),
  };
}
