import { ai_gateway_config } from '@kilocode/db/schema';
import {
  LatestAliasTargetsConfigSchema,
  type LatestAliasTarget,
  type LatestAliasTargetsConfig,
} from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type { MetadataDb } from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import {
  isLatestAliasId,
  type GatewayModelMap,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

/**
 * How old a new target must be before an alias that already has a stored target switches to it, so
 * every launch provider serves it and a gradual BYOK rollout has reached more users.
 */
export const LATEST_ALIAS_TARGET_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export type LatestAliasTargets = ReadonlyMap<string, LatestAliasTarget>;

// OpenRouter can advertise the base slug even when only the variant exists. Keep the entire
// requested suffix, replacing (not appending to) any variant already present on the target.
function targetForAlias(alias: string, slug: string): string | undefined {
  const suffix = alias.indexOf(':');
  if (suffix === -1) return slug;
  if (isLatestAliasId(slug)) return undefined;
  return normalizeModelId(slug) + alias.slice(suffix);
}

function usablePin(
  alias: string,
  targets: LatestAliasTargets,
  models: GatewayModelMap
): LatestAliasTarget | undefined {
  const pin = targets.get(alias);
  if (!pin || !alias.includes(':')) return pin;
  if (pin.target !== targetForAlias(alias, pin.target) || !Object.hasOwn(models, pin.target)) {
    return undefined;
  }
  if (
    pin.pending &&
    (pin.pending.target !== targetForAlias(alias, pin.pending.target) ||
      !Object.hasOwn(models, pin.pending.target))
  ) {
    return { alias, target: pin.target };
  }
  return pin;
}

/**
 * Throws on an invalid stored config, so the cached getter keeps its last valid value. Accepts a
 * transaction client so a caller can read the alias targets in the same snapshot as the pool
 * definition it serves from, instead of a target the next promotion has already replaced.
 */
export async function readLatestAliasTargets(
  fromDb: Pick<MetadataDb, 'select'> = readDb
): Promise<LatestAliasTargets> {
  const [row] = await fromDb
    .select({ config: ai_gateway_config.latest_alias_targets })
    .from(ai_gateway_config)
    .where(eq(ai_gateway_config.id, 1))
    .limit(1);
  if (!row?.config) return new Map();
  const { aliases } = LatestAliasTargetsConfigSchema.parse(row.config);
  return new Map(aliases.map(entry => [entry.alias, entry]));
}

export const getLatestAliasTargets = createCachedFetch<LatestAliasTargets>(
  readLatestAliasTargets,
  60_000,
  new Map(),
  { name: 'latestAliasTargets' }
);

/**
 * Only a usable stored pin replaces an alias. Raw upstream targets are for sync only.
 * Provider snapshots match aliases to standard endpoints by base slug. Leave suffixed aliases
 * on their catalog fallback there so they never inherit a paid sibling's endpoint or policy.
 */
export function applyLatestAliasTargets(
  models: GatewayModelMap,
  targets: LatestAliasTargets,
  consumer: 'provider-snapshot' | 'request' = 'provider-snapshot'
): GatewayModelMap {
  const result: GatewayModelMap = { ...models };
  for (const [alias, model] of Object.entries(models)) {
    if (!isLatestAliasId(alias)) continue;
    const pin =
      consumer === 'provider-snapshot' && alias.includes(':')
        ? undefined
        : usablePin(alias, targets, models)?.target;
    const target = pin && Object.hasOwn(models, pin) ? pin : undefined;
    if (model.alias_target?.slug === target) continue;
    result[alias] = { ...model, alias_target: target ? { slug: target } : undefined };
  }
  return result;
}

/**
 * The stored targets after a refresh. A new alias takes its
 * live target at once. An alias with a stored target switches to a new live target once that
 * target is `LATEST_ALIAS_TARGET_MIN_AGE_MS` old, counted from its `created` time or, when that is
 * unknown, from when the switch was first seen; until then the switch is kept as `pending`. An
 * alias whose stored target left the catalog switches at once. An alias the refresh reports
 * without a live target, and one the refresh omits entirely, keeps its stored entry — including
 * any pending switch — so a transient upstream omission cannot drop the pin and switch the alias
 * back the moment it reappears. Variant pins are retained only while the exact variant is listed.
 */
export function updateLatestAliasTargets(params: {
  previous: LatestAliasTargets;
  /** The gateway's models with their live alias targets. */
  models: GatewayModelMap;
  /** Model creation times in milliseconds since the epoch. */
  createdAtMs: ReadonlyMap<string, number>;
  nowMs: number;
}): LatestAliasTarget[] {
  const { previous, models, createdAtMs, nowMs } = params;
  const entries: LatestAliasTarget[] = [];
  const aliases = new Set([...Object.keys(models), ...previous.keys()]);
  for (const alias of aliases) {
    if (!isLatestAliasId(alias)) continue;
    const stored = usablePin(alias, previous, models);
    const model = Object.hasOwn(models, alias) ? models[alias] : undefined;
    const liveTarget = model?.alias_target && targetForAlias(alias, model.alias_target.slug);
    if (liveTarget === undefined || !Object.hasOwn(models, liveTarget)) {
      if (stored) entries.push(stored);
      continue;
    }
    if (!stored || stored.target === liveTarget || !Object.hasOwn(models, stored.target)) {
      entries.push({ alias, target: liveTarget });
      continue;
    }
    const effectiveAt =
      stored.pending?.target === liveTarget
        ? stored.pending.effective_at
        : new Date(
            (createdAtMs.get(liveTarget) ?? nowMs) + LATEST_ALIAS_TARGET_MIN_AGE_MS
          ).toISOString();
    entries.push(
      Date.parse(effectiveAt) <= nowMs
        ? { alias, target: liveTarget }
        : {
            alias,
            target: stored.target,
            pending: { target: liveTarget, effective_at: effectiveAt },
          }
    );
  }
  return entries.sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0));
}

export function latestAliasTargetsConfig(
  entries: readonly LatestAliasTarget[]
): LatestAliasTargetsConfig | null {
  return entries.length === 0 ? null : LatestAliasTargetsConfigSchema.parse({ aliases: entries });
}

function formatModel(modelId: string, namesById: ReadonlyMap<string, string>) {
  const name = namesById.get(modelId);
  return name ? `${name} (\`${modelId}\`)` : `\`${modelId}\``;
}

/**
 * The description suffix that names the model an alias serves and, when a switch is pending, the
 * model it switches to and roughly when.
 */
export function describeLatestAliasTarget(params: {
  target: string;
  stored: LatestAliasTarget | undefined;
  namesById: ReadonlyMap<string, string>;
  nowMs: number;
}): string {
  const { target, stored, namesById, nowMs } = params;
  const current = `This alias currently points to ${formatModel(target, namesById)}.`;
  const pending = stored?.target === target ? stored.pending : undefined;
  if (!pending || pending.target === target) return current;
  const hours = Math.max(1, Math.round((Date.parse(pending.effective_at) - nowMs) / 3_600_000));
  return `${current} It will switch to ${formatModel(pending.target, namesById)} in approximately ${hours} ${hours === 1 ? 'hour' : 'hours'}.`;
}
