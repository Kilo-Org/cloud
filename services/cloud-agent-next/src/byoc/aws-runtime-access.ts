/**
 * Cache role sessions inside one owner. Each caller still checks current connection authorization.
 * `current` reads the inputs a session must be minted from and is awaited before every return,
 * cached ones included; `resolve` receives exactly the key `current` produced, so a session can
 * never be minted from inputs other than the ones the cache admitted it under.
 */
export function createAwsRoleSessionCache<Config, Key, Access extends { expiresAt: number }>(
  current: (config: Config) => Promise<{ cacheKey: string; key: Key }>,
  resolve: (config: Config, key: Key) => Promise<Access>,
  now = Date.now
) {
  let cached: Access | undefined;
  let cachedKey: string | undefined;
  let pending: Promise<Access> | undefined;
  let pendingKey: string | undefined;
  return async (configuration: Config) => {
    const { cacheKey, key } = await current(configuration);
    if (cached !== undefined && cachedKey === cacheKey && cached.expiresAt > now() + 15 * 60_000)
      return cached;
    if (pending !== undefined && pendingKey === cacheKey) return pending;
    const request = resolve(configuration, key);
    pending = request;
    pendingKey = cacheKey;
    try {
      const resolved = await request;
      cached = resolved;
      cachedKey = cacheKey;
      return resolved;
    } finally {
      if (pending === request) {
        pending = undefined;
        pendingKey = undefined;
      }
    }
  };
}
