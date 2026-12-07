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

async function writeCachedMode(
  env: AutoRoutingModeEnv,
  key: string,
  mode: AutoRoutingMode | null
): Promise<void> {
  const kv = env.AUTO_ROUTING_CONFIG;
  if (kv === undefined) return;
  await kv
    .put(key, mode ?? MODE_CACHE_UNSET, { expirationTtl: MODE_CACHE_TTL_SECONDS })
    .catch((error: unknown) => warnCacheFailure('auto_routing_mode_cache_put_failed', key, error));
}

export async function readConfiguredAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  const key = cacheKey(owner.ownerType, owner.ownerId);
  const cached = await readCachedMode(env, key);
  if (cached.hit) return cached.mode;
  const mode = await modeStub(env, owner.ownerType, owner.ownerId).getMode();
  await writeCachedMode(env, key, mode);
  return mode;
}

export async function getConfiguredAutoRoutingMode(
  env: AutoRoutingModeEnv,
  owner: { ownerType: OwnerType; ownerId: string }
): Promise<AutoRoutingMode | null> {
  return readConfiguredAutoRoutingMode(env, owner).catch((error: unknown) => {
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
  // The object is authoritative: write it first, then let the cache catch up.
  await modeStub(env, owner.ownerType, owner.ownerId).setMode(mode);
  await writeCachedMode(env, cacheKey(owner.ownerType, owner.ownerId), mode);
}
