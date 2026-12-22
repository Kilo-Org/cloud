import 'server-only';
import type { BotRuntimePlatform } from '@kilocode/uts-contracts';

const refreshMarginSeconds = 15;
const maxCachedTokens = 1024;

export type InferenceBinding = {
  platform: BotRuntimePlatform;
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
};

export type InferenceToken = {
  value: string;
  expiresAt: number;
  resource: string;
};

export type InferenceBindingFilter = {
  platform?: string;
  integrationId?: string;
  providerAccountId?: string;
  subject?: string;
  organizationId?: string | null;
};

type CachedToken = {
  token: InferenceToken;
  expiresAtMs: number;
  binding: InferenceBinding;
};

type InFlightExchange = {
  promise: Promise<InferenceToken>;
  binding: InferenceBinding;
};

const tokenCache = new Map<string, CachedToken>();
const inFlightExchanges = new Map<string, InFlightExchange>();

export function inferenceBindingKey(binding: InferenceBinding): string {
  return JSON.stringify([
    binding.platform,
    binding.integrationId,
    binding.providerAccountId ?? null,
    binding.subject,
    binding.organizationId ?? null,
  ]);
}

export function cachedInferenceToken(key: string): InferenceToken | undefined {
  const entry = tokenCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAtMs) {
    tokenCache.delete(key);
    return undefined;
  }
  tokenCache.delete(key);
  tokenCache.set(key, entry);
  return entry.token;
}

function cacheInferenceToken(key: string, binding: InferenceBinding, token: InferenceToken): void {
  const expiresAtMs = (token.expiresAt - refreshMarginSeconds) * 1000;
  if (expiresAtMs <= Date.now()) return;
  tokenCache.delete(key);
  tokenCache.set(key, { token, expiresAtMs, binding });
  while (tokenCache.size > maxCachedTokens) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
}

export function inFlightInferenceExchange(key: string): Promise<InferenceToken> | undefined {
  return inFlightExchanges.get(key)?.promise;
}

export function startInferenceExchange(
  key: string,
  binding: InferenceBinding,
  exchange: () => Promise<InferenceToken>
): Promise<InferenceToken> {
  const promise: Promise<InferenceToken> = exchange()
    .then(token => {
      if (inFlightExchanges.get(key)?.promise === promise) {
        cacheInferenceToken(key, binding, token);
      }
      return token;
    })
    .finally(() => {
      if (inFlightExchanges.get(key)?.promise === promise) inFlightExchanges.delete(key);
    });
  inFlightExchanges.set(key, { promise, binding });
  return promise;
}

/** Evicts only the rejected credential, leaving a newer exchange for the binding in place. */
export function evictInferenceToken(key: string, tokenValue: string): void {
  const entry = tokenCache.get(key);
  if (entry?.token.value === tokenValue) tokenCache.delete(key);
}

function matchesBinding(binding: InferenceBinding, filter: InferenceBindingFilter): boolean {
  if (filter.platform !== undefined && binding.platform !== filter.platform) return false;
  if (filter.integrationId !== undefined && binding.integrationId !== filter.integrationId) {
    return false;
  }
  if (
    filter.providerAccountId !== undefined &&
    binding.providerAccountId !== filter.providerAccountId
  ) {
    return false;
  }
  if (filter.subject !== undefined && binding.subject !== filter.subject) return false;
  if (filter.organizationId !== undefined && binding.organizationId !== filter.organizationId) {
    return false;
  }
  return true;
}

export function evictBotInferenceTokens(filter: InferenceBindingFilter): void {
  for (const [key, entry] of tokenCache) {
    if (matchesBinding(entry.binding, filter)) tokenCache.delete(key);
  }
  for (const [key, entry] of inFlightExchanges) {
    if (matchesBinding(entry.binding, filter)) inFlightExchanges.delete(key);
  }
}

export function clearBotInferenceTokenCache(): void {
  tokenCache.clear();
  inFlightExchanges.clear();
}
