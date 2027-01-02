export const GMAIL_OIDC_EMAIL_CACHE_MAX_ENTRIES = 1024;
export const GMAIL_OIDC_EMAIL_CACHE_TTL_MS = 5_000;

type CacheEntry = {
  email: string;
  expiresAt: number;
};

type PendingLookup = {
  token: symbol;
  startedAt: number;
};

export type GmailOidcEmailLookup = {
  token: symbol;
  startedAt: number;
};

export type GmailOidcEmailCacheOptions = {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
};

export function gmailOidcEmailCacheKey(
  userId: string,
  audienceBase: string,
  workerEnvironment: string
): string {
  return JSON.stringify([userId, audienceBase, workerEnvironment]);
}

/**
 * Per-isolate LRU cache for a user's authoritative Gmail push service-account email.
 * Entries expire a fixed interval after their lookup started; reads do not extend the TTL.
 * Pending lookup tokens share the max-entry budget and are never shared across requests.
 */
export class GmailOidcEmailCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, PendingLookup>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: GmailOidcEmailCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? GMAIL_OIDC_EMAIL_CACHE_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? GMAIL_OIDC_EMAIL_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.email;
  }

  beginLookup(key: string): GmailOidcEmailLookup {
    const token = Symbol('gmail-oidc-email-lookup');
    const startedAt = this.now();
    this.pending.delete(key);
    this.pending.set(key, { token, startedAt });
    this.evictToCapacity();
    return { token, startedAt };
  }

  commitLookup(key: string, lookup: GmailOidcEmailLookup, email: string): void {
    const pending = this.pending.get(key);
    if (pending?.token !== lookup.token) return;
    this.pending.delete(key);
    this.entries.delete(key);
    this.entries.set(key, {
      email,
      expiresAt: lookup.startedAt + this.ttlMs,
    });
    this.evictToCapacity();
  }

  abandonLookup(key: string, lookup: GmailOidcEmailLookup): void {
    const pending = this.pending.get(key);
    if (pending?.token === lookup.token) {
      this.pending.delete(key);
    }
  }

  invalidate(key: string): void {
    this.entries.delete(key);
    this.pending.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.pending.clear();
  }

  private evictToCapacity(): void {
    while (this.entries.size + this.pending.size > this.maxEntries) {
      const oldestEntry = this.entries.keys().next();
      if (!oldestEntry.done) {
        this.entries.delete(oldestEntry.value);
        continue;
      }
      const oldestPending = this.pending.keys().next();
      if (!oldestPending.done) {
        this.pending.delete(oldestPending.value);
        continue;
      }
      break;
    }
  }
}

export const gmailOidcEmailCache = new GmailOidcEmailCache();

export function resetGmailOidcEmailCacheForTest(): void {
  gmailOidcEmailCache.clear();
}
