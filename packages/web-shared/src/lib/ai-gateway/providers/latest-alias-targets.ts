import { ai_gateway_config } from '@kilocode/db/schema';
import {
  LatestAliasTargetsConfigSchema,
  type LatestAliasTarget,
  type LatestAliasTargetsConfig,
} from '@kilocode/db/schema-types';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { selectGatewayConfigRow } from '@kilocode/web-shared/lib/ai-gateway/select-gateway-config-row';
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
const UNCONFIRMED_SWITCH_GRACE_MS = 24 * 60 * 60 * 1000;

export type LatestAliasTargets = ReadonlyMap<string, LatestAliasTarget>;

/**
 * Throws on an invalid stored config, so the cached getter keeps its last valid value. Accepts a
 * transaction client so a caller can read the alias targets in the same snapshot as the pool
 * definition it serves from, instead of a target the next promotion has already replaced.
 */
export async function readLatestAliasTargets(
  fromDb: Pick<MetadataDb, 'select'> = readDb
): Promise<LatestAliasTargets> {
  const config = await selectGatewayConfigRow(fromDb, ai_gateway_config.latest_alias_targets);
  if (!config) return new Map();
  const { aliases } = LatestAliasTargetsConfigSchema.parse(config);
  return new Map(aliases.map(entry => [entry.alias, entry]));
}

export const getLatestAliasTargets = createCachedFetch<LatestAliasTargets>(
  readLatestAliasTargets,
  60_000,
  new Map(),
  { name: 'latestAliasTargets' }
);

/** Only a usable stored pin replaces an alias. Raw upstream targets are for sync only. */
export function applyLatestAliasTargets(
  models: GatewayModelMap,
  targets: LatestAliasTargets
): GatewayModelMap {
  const result: GatewayModelMap = { ...models };
  for (const [alias, model] of Object.entries(models)) {
    if (!isLatestAliasId(alias)) continue;
    const pin = targets.get(alias)?.target;
    const target = pin && Object.hasOwn(models, pin) ? pin : undefined;
    if (model.alias_target?.slug === target) continue;
    result[alias] = { ...model, alias_target: target ? { slug: target } : undefined };
  }
  return result;
}

/**
 * Only listed targets can be current or pending. A new alias or one whose target disappeared
 * takes its live target immediately. Otherwise wait until the replacement is 24 hours old,
 * counting from first sighting if its creation time is unknown. If the alias has no usable
 * live target a day after eligibility, forget the switch but keep the last stable target.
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
    // An explicit variant overrides the advertised suffix; otherwise keep the reported ID.
    const suffix = alias.slice(normalizeModelId(alias).length);
    const targetForAlias = (id: string) => (suffix ? normalizeModelId(id) + suffix : id);
    const isListed = (id: string) =>
      Object.hasOwn(models, id) && !isLatestAliasId(id) && targetForAlias(id) === id;
    const slug = Object.hasOwn(models, alias) ? models[alias]?.alias_target?.slug : undefined;
    const liveTarget = slug && targetForAlias(slug);
    const stored = previous.get(alias);
    if (!liveTarget || !isListed(liveTarget)) {
      if (!stored || !isListed(stored.target)) continue;
      const { pending } = stored;
      const discardPending =
        pending &&
        (!isListed(pending.target) ||
          nowMs - Date.parse(pending.effective_at) >= UNCONFIRMED_SWITCH_GRACE_MS);
      entries.push(discardPending ? { alias, target: stored.target } : stored);
      continue;
    }
    if (!stored || stored.target === liveTarget || !isListed(stored.target)) {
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
