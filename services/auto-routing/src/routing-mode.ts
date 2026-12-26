import {
  AutoRoutingModeSchema,
  DEFAULT_AUTO_ROUTING_MODE,
  type AutoRoutingMode,
  type OwnerType,
} from '@kilocode/auto-routing-contracts';
import { formatError } from '@kilocode/worker-utils';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { assertDoCapability, doCapability, type DoCapabilityEnv } from './do-capability';

export type AutoRoutingModeEnv = Pick<Env, 'AUTO_ROUTING_MODE_CONFIG'> & DoCapabilityEnv;

function modeKey(ownerType: OwnerType, ownerId: string): string {
  return `${ownerType}:${ownerId}`;
}

function parseStoredMode(raw: unknown): AutoRoutingMode | null {
  const parsed = AutoRoutingModeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const MODE_STORAGE_KEY = 'mode';
const PERSISTED_KEY = 'persisted';

export class AutoRoutingModeConfigDO extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    // Idempotent read: one multi-key get and at most one constant marker put.
    retryable(this.prototype.getMode);
    /* oxlint-enable typescript/unbound-method */
  }

  async getMode(capability?: string): Promise<AutoRoutingMode | null> {
    await assertDoCapability(this.env, 'AutoRoutingModeConfigDO', 'getMode', this.ctx, capability);
    const entries = await this.ctx.storage.get([MODE_STORAGE_KEY, PERSISTED_KEY]);
    const storedMode = entries.get(MODE_STORAGE_KEY);
    if (storedMode === undefined && entries.get(PERSISTED_KEY) === undefined) {
      await this.ctx.storage.put(PERSISTED_KEY, true);
    }
    return parseStoredMode(storedMode);
  }

  async setMode(mode: AutoRoutingMode | null, capability?: string): Promise<void> {
    await assertDoCapability(this.env, 'AutoRoutingModeConfigDO', 'setMode', this.ctx, capability);
    if (mode !== null) {
      await this.ctx.storage.put(MODE_STORAGE_KEY, mode);
      return;
    }
    await this.ctx.storage.delete(MODE_STORAGE_KEY);
    await this.ctx.storage.put(PERSISTED_KEY, true);
  }
}

async function readStoredMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  const namespace = env.AUTO_ROUTING_MODE_CONFIG;
  const id = namespace.idFromName(modeKey(owner.ownerType, owner.ownerId));
  const capability = await doCapability(env, 'AutoRoutingModeConfigDO', 'getMode', id);
  return namespace.get(id).getMode(...capability);
}

type ModeBinding = AutoRoutingModeEnv['AUTO_ROUTING_MODE_CONFIG'];
type CachedModeRead = { mode: AutoRoutingMode | null; expiresAt: number };
type ModeCache = {
  reads: Map<string, CachedModeRead>;
  // Monotonic per-binding epoch bumped on every save; never evicted, so an in-flight read
  // started before a save can never re-match after intervening saves.
  epoch: number;
};

/**
 * `/decide` caches one owner's mode in this isolate for this long. Settings screens always read
 * the owner object, so only routing decisions tolerate this bounded propagation delay when a
 * save lands in another isolate.
 */
export const AUTO_ROUTING_MODE_CACHE_TTL_MS = 15_000;
/** Bound on each isolate map so a flood of distinct owners cannot grow it without limit. */
export const AUTO_ROUTING_MODE_CACHE_MAX_ENTRIES = 1_000;

// Keyed by the binding object, which is stable for the isolate's lifetime.
const modeCaches = new Map<ModeBinding, ModeCache>();

/** Isolate caches are module state; tests that reuse one env reset them between cases. */
export function clearAutoRoutingModeCacheForTest(): void {
  modeCaches.clear();
}

/** Ages every cached read, so a test can prove the TTL re-reads the owner object. */
export function ageAutoRoutingModeCacheForTest(byMs: number): void {
  for (const cache of modeCaches.values()) {
    for (const entry of cache.reads.values()) entry.expiresAt -= byMs;
  }
}

function cacheFor(env: AutoRoutingModeEnv): ModeCache {
  const binding = env.AUTO_ROUTING_MODE_CONFIG;
  const existing = modeCaches.get(binding);
  if (existing !== undefined) return existing;
  const created: ModeCache = { reads: new Map(), epoch: 0 };
  modeCaches.set(binding, created);
  return created;
}

/** Inserts with recency, evicting the oldest key once the map is at its bound. */
function boundedSet<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > AUTO_ROUTING_MODE_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

/**
 * Authoritative read for settings screens: the owner object is the only source, so a settings
 * GET never shows a cached value.
 */
export async function readConfiguredAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  return readStoredMode(env, owner);
}

function readCachedAutoRoutingMode(
  cache: ModeCache,
  key: string
): { hit: boolean; mode: AutoRoutingMode | null } {
  const cached = cache.reads.get(key);
  if (cached === undefined) return { hit: false, mode: null };
  if (cached.expiresAt > Date.now()) return { hit: true, mode: cached.mode };
  cache.reads.delete(key);
  return { hit: false, mode: null };
}

/** Synchronous cache peek so a warm organization mode can short-circuit before any DO RPC. */
function readFreshCachedAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): AutoRoutingMode | null {
  const cache = modeCaches.get(env.AUTO_ROUTING_MODE_CONFIG);
  if (cache === undefined) return null;
  return readCachedAutoRoutingMode(cache, modeKey(owner.ownerType, owner.ownerId)).mode;
}

/** Hot-path read for /decide: a short isolate cache around the authoritative owner object. */
async function readHotAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  const key = modeKey(owner.ownerType, owner.ownerId);
  const cache = cacheFor(env);
  const cached = readCachedAutoRoutingMode(cache, key);
  if (cached.hit) return cached.mode;
  const epoch = cache.epoch;
  const expiresAt = Date.now() + AUTO_ROUTING_MODE_CACHE_TTL_MS;
  const mode = await readStoredMode(env, owner);
  // A save during the read bumped the epoch and invalidated the cache; storing now would
  // republish the value that save replaced. Also skip storing if the TTL elapsed in flight.
  if (cache.epoch === epoch && expiresAt > Date.now()) {
    boundedSet(cache.reads, key, { mode, expiresAt });
  }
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
  const orgOwner = owner.organizationId
    ? { ownerType: 'org' as const, ownerId: owner.organizationId }
    : null;
  if (orgOwner) {
    const cachedOrgMode = readFreshCachedAutoRoutingMode(env, orgOwner);
    if (cachedOrgMode) return { mode: cachedOrgMode, source: 'org' };
  }
  const userOwner = { ownerType: 'user' as const, ownerId: owner.userId };
  if (orgOwner === null) {
    const userMode = await getConfiguredAutoRoutingMode(env, userOwner);
    if (userMode) return { mode: userMode, source: 'user' };
    return { mode: DEFAULT_AUTO_ROUTING_MODE, source: 'default' };
  }
  const [orgMode, userMode] = await Promise.all([
    getConfiguredAutoRoutingMode(env, orgOwner),
    getConfiguredAutoRoutingMode(env, userOwner),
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
  // The object is authoritative and single-threaded per owner; no second store can drift.
  const namespace = env.AUTO_ROUTING_MODE_CONFIG;
  const id = namespace.idFromName(modeKey(owner.ownerType, owner.ownerId));
  const capability = await doCapability(env, 'AutoRoutingModeConfigDO', 'setMode', id);
  await namespace.get(id).setMode(mode, ...capability);
  const cache = cacheFor(env);
  const key = modeKey(owner.ownerType, owner.ownerId);
  cache.reads.delete(key);
  cache.epoch += 1;
}
