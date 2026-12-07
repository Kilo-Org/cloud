/**
 * Cache role sessions inside one owner. Each caller still checks current connection authorization.
 * `keyOf` adds the inputs that must invalidate a session (such as the bootstrap principal): it is
 * awaited before every return, cached ones included, so a changed input starts a new session.
 */
export function createAwsRoleSessionCache<
  Config,
  Access extends { config: Config; expiresAt: number },
>(
  resolve: (config: Config) => Promise<Access>,
  now = Date.now,
  keyOf: (config: Config) => Promise<string> = async config => JSON.stringify(config)
) {
  let cached: Access | undefined;
  let cachedKey: string | undefined;
  let pending: Promise<Access> | undefined;
  let pendingKey: string | undefined;
  return async (configuration: Config) => {
    const key = await keyOf(configuration);
    if (cached !== undefined && cachedKey === key && cached.expiresAt > now() + 15 * 60_000)
      return cached;
    if (pending !== undefined && pendingKey === key) return pending;
    const request = resolve(configuration);
    pending = request;
    pendingKey = key;
    try {
      const resolved = await request;
      cached = resolved;
      cachedKey = key;
      return resolved;
    } finally {
      if (pending === request) {
        pending = undefined;
        pendingKey = undefined;
      }
    }
  };
}
