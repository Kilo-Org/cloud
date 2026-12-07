import {
  AutoRoutingModeSchema,
  DEFAULT_AUTO_ROUTING_MODE,
  type AutoRoutingMode,
  type OwnerType,
} from '@kilocode/auto-routing-contracts';
import { formatError } from '@kilocode/worker-utils';
import { DurableObject } from 'cloudflare:workers';

// `AUTO_ROUTING_CONFIG` is optional so a test can build the smallest env these functions need;
// production always binds it.
export type AutoRoutingModeEnv = Pick<Env, 'AUTO_ROUTING_MODE_CONFIG'> & {
  AUTO_ROUTING_CONFIG?: KVNamespace;
};

function modeKey(ownerType: OwnerType, ownerId: string): string {
  return `${ownerType}:${ownerId}`;
}

function parseStoredMode(raw: unknown): AutoRoutingMode | null {
  const parsed = AutoRoutingModeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const MODE_STORAGE_KEY = 'mode';

// Owners change a mode from the admin page, so the cache only has to survive the next /decide.
const MODE_CACHE_PREFIX = 'routing-mode:';
const MODE_CACHE_TTL_SECONDS = 300;
// A missing override is cached too; otherwise every /decide wakes the owner's object to learn
// that it has nothing saved.
const MODE_CACHE_UNSET = '__unset__';

export class AutoRoutingModeConfigDO extends DurableObject<Env> {
  async getMode(): Promise<AutoRoutingMode | null> {
    return parseStoredMode(await this.ctx.storage.get(MODE_STORAGE_KEY));
  }

  async setMode(mode: AutoRoutingMode | null): Promise<void> {
    if (mode !== null) {
      await this.ctx.storage.put(MODE_STORAGE_KEY, mode);
      return;
    }
    await this.ctx.storage.delete(MODE_STORAGE_KEY);
    // A cleared owner object holds only its key, so dropping every row stops its storage bill.
    // An object that still holds the pre-v2 frozen pool snapshot keeps that snapshot for a
    // rollback, so only its mode row goes.
    const remaining = await this.ctx.storage.list({ limit: 1 });
    if (remaining.size === 0) await this.ctx.storage.deleteAll();
  }
}

function modeStub(env: AutoRoutingModeEnv, ownerType: OwnerType, ownerId: string) {
  const namespace = env.AUTO_ROUTING_MODE_CONFIG;
  return namespace.get(namespace.idFromName(modeKey(ownerType, ownerId)));
}

function cacheKey(ownerType: OwnerType, ownerId: string): string {
  return `${MODE_CACHE_PREFIX}${modeKey(ownerType, ownerId)}`;
}

function warnCacheFailure(event: string, key: string, error: unknown): void {
  console.warn(JSON.stringify({ event, key, ...formatError(error) }));
}

// KV is written ONLY by a save, never by a read, so a read-through fill can never republish a
// stale mode after a newer save and cold reads never spend KV's 1-write/sec/key budget.
// A KV miss is instead cached briefly in the isolate, per env, so a hot /decide wakes the owner
// object at most once per window instead of on every request.
const MODE_MISS_CACHE_TTL_MS = 30_000;
type ModeMiss = { mode: AutoRoutingMode | null; expiresAt: number };
// Keyed by the binding object, which is stable for the isolate's lifetime.
const modeMissCache = new Map<
  AutoRoutingModeEnv['AUTO_ROUTING_MODE_CONFIG'],
  Map<string, ModeMiss>
>();

/** Isolate caches are module state; tests that reuse one env reset them between cases. */
export function clearAutoRoutingModeCacheForTest(): void {
  modeMissCache.clear();
}

function missCache(env: AutoRoutingModeEnv): Map<string, ModeMiss> {
  const namespace = env.AUTO_ROUTING_MODE_CONFIG;
  const existing = modeMissCache.get(namespace);
  if (existing !== undefined) return existing;
  const created = new Map<string, ModeMiss>();
  modeMissCache.set(namespace, created);
  return created;
}

type CachedMode = { hit: true; mode: AutoRoutingMode | null } | { hit: false };

async function readCachedMode(env: AutoRoutingModeEnv, key: string): Promise<CachedMode> {
  const kv = env.AUTO_ROUTING_CONFIG;
  if (kv === undefined) return { hit: false };
  let raw: string | null;
  try {
    raw = await kv.get(key);
  } catch (error: unknown) {
    warnCacheFailure('auto_routing_mode_cache_read_failed', key, error);
    return { hit: false };
  }
  if (raw === null) return { hit: false };
  if (raw === MODE_CACHE_UNSET) return { hit: true, mode: null };
  const mode = parseStoredMode(raw);
  if (mode !== null) return { hit: true, mode };
  warnCacheFailure('auto_routing_mode_cache_corrupt', key, new Error('invalid cached mode'));
  return { hit: false };
}

/** Publishes a saved mode. A failed put removes the key; if that also fails, the save fails. */
async function publishModeCache(
  env: AutoRoutingModeEnv,
  key: string,
  mode: AutoRoutingMode | null
): Promise<void> {
  const kv = env.AUTO_ROUTING_CONFIG;
  if (kv === undefined) return;
  try {
    await kv.put(key, mode ?? MODE_CACHE_UNSET, { expirationTtl: MODE_CACHE_TTL_SECONDS });
  } catch (error: unknown) {
    warnCacheFailure('auto_routing_mode_cache_put_failed', key, error);
    try {
      await kv.delete(key);
    } catch {
      // The old cached value would outlive this save, so the save must not report success.
      throw error;
    }
  }
}

/**
 * Authoritative read for settings screens: the owner object is the only source, so a settings
 * GET never shows a cached value and never writes the cache.
 */
export async function readConfiguredAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  return modeStub(env, owner.ownerType, owner.ownerId).getMode();
}

/** Hot-path read for /decide: KV first, then a brief per-isolate cache of the object's answer. */
async function readHotAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  const cached = await readCachedMode(env, cacheKey(owner.ownerType, owner.ownerId));
  if (cached.hit) return cached.mode;
  const key = modeKey(owner.ownerType, owner.ownerId);
  const cache = missCache(env);
  const miss = cache.get(key);
  if (miss !== undefined && miss.expiresAt > Date.now()) return miss.mode;
  const mode = await modeStub(env, owner.ownerType, owner.ownerId).getMode();
  cache.set(key, { mode, expiresAt: Date.now() + MODE_MISS_CACHE_TTL_MS });
  return mode;
}

export async function getConfiguredAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  return readHotAutoRoutingMode(env, owner).catch((error: unknown) => {
    console.warn(
      JSON.stringify({
        event: 'auto_routing_config_read_failed',
        key: modeKey(owner.ownerType, owner.ownerId),
        ...formatError(error),
      })
    );
    return null;
  });
}

export type AutoRoutingModeSource = 'org' | 'user' | 'default';

export async function resolveAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { userId: string; organizationId: string | null }
): Promise<{ mode: AutoRoutingMode; source: AutoRoutingModeSource }> {
  const [orgMode, userMode] = await Promise.all([
    owner.organizationId
      ? getConfiguredAutoRoutingMode(env, { ownerType: 'org', ownerId: owner.organizationId })
      : null,
    getConfiguredAutoRoutingMode(env, { ownerType: 'user', ownerId: owner.userId }),
  ]);
  if (orgMode) return { mode: orgMode, source: 'org' };
  if (userMode) return { mode: userMode, source: 'user' };
  return { mode: DEFAULT_AUTO_ROUTING_MODE, source: 'default' };
}

export async function getAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { userId: string; organizationId: string | null }
): Promise<AutoRoutingMode> {
  return (await resolveAutoRoutingMode(env, owner)).mode;
}

export async function setAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string },
  mode: AutoRoutingMode | null
): Promise<void> {
  // The object is authoritative: write it first, then publish the cache.
  await modeStub(env, owner.ownerType, owner.ownerId).setMode(mode);
  missCache(env).delete(modeKey(owner.ownerType, owner.ownerId));
  await publishModeCache(env, cacheKey(owner.ownerType, owner.ownerId), mode);
}
