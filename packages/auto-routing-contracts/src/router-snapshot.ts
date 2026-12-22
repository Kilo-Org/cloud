import * as z from 'zod';
import {
  CLASSIFIER_WINNER_KV_KEY,
  ClassifierWinnerSchema,
  type ClassifierWinner,
} from './benchmark';
import {
  CLASSIFIER_MODEL_CONFIG_KEY,
  MODEL_CAPABILITIES_KV_KEY,
  ModelCapabilitiesCacheRowSchema,
  type ModelCapabilitiesCacheRow,
} from './model-capabilities';
import { AUTO_ROUTERS, type AutoRouter } from './router';
import { routingTableKvKey, RoutingTableSchema, type RoutingTable } from './routing-table';

export const DEFAULT_CLASSIFIER_MODEL = 'typesafe/jev-1.13';

export const ROUTER_SNAPSHOT_VERSION_NAMES = ['baseline', 'candidate'] as const;
export const RouterSnapshotVersionNameSchema = z.enum(ROUTER_SNAPSHOT_VERSION_NAMES);
export type RouterSnapshotVersionName = z.infer<typeof RouterSnapshotVersionNameSchema>;

export const RouterSnapshotVersionSchema = z.object({
  kv: z.record(z.string(), z.string()),
});

export const RouterSnapshotSchema = z.object({
  baseline: RouterSnapshotVersionSchema,
  candidate: RouterSnapshotVersionSchema,
});
export type RouterSnapshot = z.infer<typeof RouterSnapshotSchema>;

export type ClassifierModelResolution = {
  model: string;
  override: string | null;
  benchmarkWinner: string | null;
};

export type RouterVersionSummary = {
  classifierModel: string;
  classifierModelSource: typeof CLASSIFIER_MODEL_CONFIG_KEY | typeof CLASSIFIER_WINNER_KV_KEY;
  routers: Record<AutoRouter, { tableVersion: string; models: number }>;
  tombstonedModels: string[];
};

export type RouterVersionTables = Record<AutoRouter, RoutingTable>;

export type ResolvedRouterSnapshot = {
  snapshot: RouterSnapshot;
  versions: Record<RouterSnapshotVersionName, RouterVersionSummary>;
  tables: Record<RouterSnapshotVersionName, RouterVersionTables>;
};

function parseSnapshotJson(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

export function parseClassifierWinner(raw: string | null | undefined): ClassifierWinner | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = ClassifierWinnerSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function resolveClassifierModel(
  overrideRaw: string | null | undefined,
  winner: ClassifierWinner | null | undefined
): ClassifierModelResolution {
  const override = overrideRaw?.trim() || null;
  const benchmarkWinner = winner?.model ?? null;
  return {
    model: override ?? benchmarkWinner ?? DEFAULT_CLASSIFIER_MODEL,
    override,
    benchmarkWinner,
  };
}

/**
 * Resolve the classifier model from a snapshot's baseline KV the same way the
 * auto-routing worker resolves it: trimmed override, schema-valid winner, then
 * the canonical default. This does not validate the full snapshot contract.
 */
export function resolveSnapshotClassifierModel(snapshot: unknown): string {
  const baseline =
    typeof snapshot === 'object' && snapshot !== null && !Array.isArray(snapshot)
      ? (snapshot as Record<string, unknown>).baseline
      : undefined;
  const kv =
    typeof baseline === 'object' && baseline !== null && !Array.isArray(baseline)
      ? (baseline as Record<string, unknown>).kv
      : undefined;
  if (typeof kv !== 'object' || kv === null || Array.isArray(kv)) {
    throw new Error('Snapshot lacks baseline KV for the classifier model');
  }
  const values = kv as Record<string, unknown>;
  const overrideValue = values[CLASSIFIER_MODEL_CONFIG_KEY];
  const override = typeof overrideValue === 'string' ? overrideValue : null;
  const winnerRaw = values[CLASSIFIER_WINNER_KV_KEY];
  const winner = parseClassifierWinner(typeof winnerRaw === 'string' ? winnerRaw : null);
  return resolveClassifierModel(override, winner).model;
}

function inspectRouterSnapshotVersion(
  version: RouterSnapshotVersionName,
  kv: Record<string, string>
): { summary: RouterVersionSummary; tables: RouterVersionTables } {
  const capabilitiesRaw = kv[MODEL_CAPABILITIES_KV_KEY];
  if (capabilitiesRaw === undefined) {
    throw new Error(`${version}: ${MODEL_CAPABILITIES_KV_KEY} missing`);
  }
  const capabilities = parseSnapshotJson(
    capabilitiesRaw,
    `${version}: ${MODEL_CAPABILITIES_KV_KEY}`
  );
  if (typeof capabilities !== 'object' || capabilities === null || Array.isArray(capabilities)) {
    throw new Error(`${version}: ${MODEL_CAPABILITIES_KV_KEY} must be an object`);
  }
  const capabilityRows = new Map<string, ModelCapabilitiesCacheRow>();
  for (const [id, row] of Object.entries(capabilities)) {
    const parsed = ModelCapabilitiesCacheRowSchema.safeParse(row);
    if (!parsed.success) {
      throw new Error(`${version}: ${MODEL_CAPABILITIES_KV_KEY} row ${id} is invalid`);
    }
    capabilityRows.set(id, parsed.data);
  }

  const routers = {} as RouterVersionSummary['routers'];
  const tables = {} as RouterVersionTables;
  const tombstoned = new Set<string>();
  for (const router of AUTO_ROUTERS) {
    const key = routingTableKvKey(router);
    const raw = kv[key];
    if (raw === undefined) throw new Error(`${version}: ${key} missing`);
    const table = RoutingTableSchema.safeParse(parseSnapshotJson(raw, `${version}: ${key}`));
    if (!table.success) throw new Error(`${version}: ${key} fails RoutingTableSchema`);
    tables[router] = table.data;
    const models = new Set<string>();
    for (const route of Object.values(table.data.routes)) {
      for (const candidate of route) models.add(candidate.model);
    }
    const missing = [...models].filter(id => !capabilityRows.has(id));
    if (missing.length > 0) {
      throw new Error(
        `${version}: ${router} table models lack capability rows: ${missing.join(', ')}`
      );
    }
    for (const id of models) {
      if (capabilityRows.get(id)?.absent === true) tombstoned.add(id);
    }
    routers[router] = { tableVersion: table.data.version, models: models.size };
  }

  const winnerRaw = kv[CLASSIFIER_WINNER_KV_KEY];
  if (winnerRaw === undefined) throw new Error(`${version}: ${CLASSIFIER_WINNER_KV_KEY} missing`);
  const winner = ClassifierWinnerSchema.safeParse(
    parseSnapshotJson(winnerRaw, `${version}: ${CLASSIFIER_WINNER_KV_KEY}`)
  );
  if (!winner.success) {
    throw new Error(`${version}: ${CLASSIFIER_WINNER_KV_KEY} fails ClassifierWinnerSchema`);
  }

  const resolved = resolveClassifierModel(kv[CLASSIFIER_MODEL_CONFIG_KEY], winner.data);
  return {
    summary: {
      classifierModel: resolved.model,
      classifierModelSource:
        resolved.override === null ? CLASSIFIER_WINNER_KV_KEY : CLASSIFIER_MODEL_CONFIG_KEY,
      routers,
      tombstonedModels: [...tombstoned].sort(),
    },
    tables,
  };
}

export function validateRouterSnapshotVersion(
  version: RouterSnapshotVersionName,
  kv: Record<string, string>
): RouterVersionSummary {
  return inspectRouterSnapshotVersion(version, kv).summary;
}

export function resolveRouterSnapshot(snapshot: unknown): ResolvedRouterSnapshot {
  const parsed = RouterSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) throw new Error(`Snapshot is invalid: ${parsed.error.message}`);
  const baseline = inspectRouterSnapshotVersion('baseline', parsed.data.baseline.kv);
  const candidate = inspectRouterSnapshotVersion('candidate', parsed.data.candidate.kv);
  return {
    snapshot: parsed.data,
    versions: { baseline: baseline.summary, candidate: candidate.summary },
    tables: { baseline: baseline.tables, candidate: candidate.tables },
  };
}
