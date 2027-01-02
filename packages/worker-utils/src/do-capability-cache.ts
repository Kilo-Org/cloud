import { bytesToBase64url } from './base64url';

const TEXT_ENCODER = new TextEncoder();

export type CapabilityCacheEntry = { mac: Uint8Array; token: string; expiresAt: number };

export type DoCapabilityMacCacheOptions = {
  hash: 'SHA-256' | 'SHA-384';
  domain: string;
  tokenPrefix: string;
  ttlMs: number;
  maxEntries?: number;
  maxKeys?: number;
};

export type DoCapabilityMacCache = {
  capabilityMac(
    secret: string,
    doClass: string,
    method: string,
    objectName: string,
    bucket: number
  ): Promise<CapabilityCacheEntry>;
  clear(): void;
};

export function createDoCapabilityMacCache({
  hash,
  domain,
  tokenPrefix,
  ttlMs,
  maxEntries = 256,
  maxKeys = 4,
}: DoCapabilityMacCacheOptions): DoCapabilityMacCache {
  /** Imported HMAC keys by secret text; rotation keeps at most the current and previous. */
  const importedKeys = new Map<string, Promise<CryptoKey>>();
  const capabilityCache = new Map<string, CapabilityCacheEntry>();

  function capabilityCacheKey(
    secret: string,
    doClass: string,
    method: string,
    objectName: string,
    bucket: number
  ): string {
    // Length-prefix every component so no separator can appear inside a field and collide.
    const prefix = `${secret.length}:${secret}|${doClass.length}:${doClass}|`;
    return `${prefix}${method.length}:${method}|${objectName.length}:${objectName}|${bucket}`;
  }

  function cachedCapability(key: string, now: number): CapabilityCacheEntry | undefined {
    const entry = capabilityCache.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now) {
      capabilityCache.delete(key);
      return undefined;
    }
    // Refresh recency so hot buckets survive capacity eviction.
    capabilityCache.delete(key);
    capabilityCache.set(key, entry);
    return entry;
  }

  function storeCapability(key: string, entry: CapabilityCacheEntry, now: number): void {
    if (capabilityCache.has(key)) capabilityCache.delete(key);
    for (const [cachedKey, cached] of capabilityCache) {
      if (cached.expiresAt <= now) capabilityCache.delete(cachedKey);
    }
    while (capabilityCache.size >= maxEntries) {
      const oldest = capabilityCache.keys().next().value;
      if (oldest === undefined) break;
      capabilityCache.delete(oldest);
    }
    capabilityCache.set(key, entry);
  }

  function importCapabilityKey(secret: string): Promise<CryptoKey> {
    let imported = importedKeys.get(secret);
    if (imported === undefined) {
      if (importedKeys.size >= maxKeys) importedKeys.clear();
      imported = crypto.subtle.importKey(
        'raw',
        TEXT_ENCODER.encode(secret),
        { name: 'HMAC', hash },
        false,
        ['sign']
      );
      importedKeys.set(secret, imported);
      imported.catch(() => {
        if (importedKeys.get(secret) === imported) importedKeys.delete(secret);
      });
    }
    return imported;
  }

  return {
    async capabilityMac(secret, doClass, method, objectName, bucket) {
      const cacheKey = capabilityCacheKey(secret, doClass, method, objectName, bucket);
      const now = Date.now();
      const cached = cachedCapability(cacheKey, now);
      if (cached !== undefined) return cached;
      const key = await importCapabilityKey(secret);
      const mac = new Uint8Array(
        await crypto.subtle.sign(
          'HMAC',
          key,
          TEXT_ENCODER.encode(`${domain}\n${doClass}\n${method}\n${objectName}\n${bucket}`)
        )
      );
      const entry: CapabilityCacheEntry = {
        mac,
        token: `${tokenPrefix}.${bytesToBase64url(mac)}`,
        expiresAt: now + ttlMs,
      };
      storeCapability(cacheKey, entry, now);
      return entry;
    },
    clear() {
      capabilityCache.clear();
      importedKeys.clear();
    },
  };
}
