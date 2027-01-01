import { Buffer } from 'node:buffer';
import { decryptWithSymmetricKey, encryptWithSymmetricKey } from '@kilocode/encryption';
import type { z } from 'zod';

type CapabilityEnvelopeFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';
type CapabilityEnvelopeErrorFactory = (reason: CapabilityEnvelopeFailureReason) => Error;
type EnvelopeOptions<T> = {
  prefix: string;
  claimsSchema: z.ZodType<T>;
  createError: CapabilityEnvelopeErrorFactory;
  encryptionKey: string;
};

export const DEFAULT_CAPABILITY_CACHE_MAX_ENTRIES = 1000;
export const DEFAULT_CAPABILITY_CACHE_TTL_MS = 60_000;

type CachedCapabilityEntry<T> = {
  encryptionKey: string;
  claims: T;
  cachedAt: number;
};

export type SessionCapabilityCacheLookup<T extends { expiresAt: number }> =
  | { state: 'hit'; claims: T }
  | { state: 'expired' }
  | { state: 'miss' };

export interface SessionCapabilityCache<T extends { expiresAt: number }> {
  get(capability: string, encryptionKey: string): SessionCapabilityCacheLookup<T>;
  set(capability: string, encryptionKey: string, claims: T): void;
  invalidate(capability: string): void;
  clear(): void;
  readonly size: number;
}

export type SessionCapabilityCacheOptions = {
  maxEntries?: number;
  ttlMs?: number;
};

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as unknown as Record<string, unknown>)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}

export function createSessionCapabilityCache<T extends { expiresAt: number }>(
  options: SessionCapabilityCacheOptions = {}
): SessionCapabilityCache<T> {
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? DEFAULT_CAPABILITY_CACHE_MAX_ENTRIES)
  );
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_CAPABILITY_CACHE_TTL_MS);
  const entries = new Map<string, CachedCapabilityEntry<T>>();

  return {
    get(capability, encryptionKey) {
      const entry = entries.get(capability);
      if (!entry) return { state: 'miss' };
      const now = Date.now();
      if (now - entry.cachedAt >= ttlMs) {
        entries.delete(capability);
        return { state: 'miss' };
      }
      if (entry.encryptionKey !== encryptionKey) return { state: 'miss' };
      if (entry.claims.expiresAt <= now) {
        entries.delete(capability);
        return { state: 'expired' };
      }
      // Refresh recency without extending the insertion-based TTL.
      entries.delete(capability);
      entries.set(capability, entry);
      return { state: 'hit', claims: entry.claims };
    },
    set(capability, encryptionKey, claims) {
      if (entries.has(capability)) entries.delete(capability);
      entries.set(capability, { encryptionKey, claims, cachedAt: Date.now() });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    invalidate(capability) {
      entries.delete(capability);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

function hasCanonicalEncryptedValueFormat(encrypted: string): boolean {
  const parts = encrypted.split(':');
  if (parts.length !== 3 || parts.some(part => !part)) return false;
  const lengths = parts.map(part => {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(part)) return null;
    const decoded = Buffer.from(part, 'base64');
    return decoded.toString('base64') === part ? decoded.length : null;
  });
  return lengths[0] === 16 && lengths[1] === 16 && lengths[2] !== null;
}

export function encodeCapabilityEnvelope<T>(
  options: EnvelopeOptions<T> & { claims: unknown }
): string {
  const { prefix, claims, claimsSchema, createError, encryptionKey } = options;
  const parsed = claimsSchema.safeParse(claims);
  if (!parsed.success) throw createError('invalid_capability');
  try {
    return `${prefix}${encryptWithSymmetricKey(JSON.stringify(parsed.data), encryptionKey)}`;
  } catch {
    throw createError('capability_configuration_error');
  }
}

export function decodeCapabilityEnvelope<T extends { expiresAt: number }>(
  options: EnvelopeOptions<T> & {
    capability: string;
    beforeDecrypt?: () => T | undefined;
    validateClaims?: (claims: T) => boolean;
    onDecoded?: (claims: T) => T;
  }
): T {
  const { capability, prefix, claimsSchema, createError, encryptionKey } = options;
  if (!capability.startsWith(prefix)) throw createError('invalid_capability');
  const encrypted = capability.slice(prefix.length);
  if (!hasCanonicalEncryptedValueFormat(encrypted)) throw createError('invalid_capability');
  const cached = options.beforeDecrypt?.();
  if (cached !== undefined) return cached;
  let value: unknown;
  try {
    value = JSON.parse(decryptWithSymmetricKey(encrypted, encryptionKey));
  } catch {
    throw createError('invalid_capability');
  }
  const parsed = claimsSchema.safeParse(value);
  if (!parsed.success || (options.validateClaims && !options.validateClaims(parsed.data))) {
    throw createError('invalid_capability');
  }
  if (parsed.data.expiresAt <= Date.now()) throw createError('expired_capability');
  return options.onDecoded ? options.onDecoded(parsed.data) : parsed.data;
}
