'use client';

import { kiloChatTokenResponseSchema } from '@/lib/kilo-chat/token-schema';

type TokenIssuer = 'legacy' | 'uts';

type CachedToken = {
  token: string;
  refreshAt: number;
};

const RETRY_BACKOFF_MS = 5_000;
const EARLY_REFRESH_FRACTION = 1 / 6;
const MAX_EARLY_REFRESH_MS = 5 * 60 * 1000;

/** When to renew a token received at `receivedAt` that expires at `expiresAt`. */
export function kiloChatRefreshAt(receivedAt: number, expiresAt: number): number {
  const lifetime = Math.max(0, expiresAt - receivedAt);
  return expiresAt - Math.min(MAX_EARLY_REFRESH_MS, lifetime * EARLY_REFRESH_FRACTION);
}

async function fetchToken(path: string, requiredIssuer?: TokenIssuer): Promise<CachedToken> {
  const res = await fetch(path, { method: 'POST' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to fetch kilo-chat token: ${res.status} ${body}`);
  }
  const data: unknown = await res.json();
  const parsed = kiloChatTokenResponseSchema.parse(data);
  if (requiredIssuer !== undefined && parsed.issuer !== requiredIssuer) {
    throw new Error(`Unexpected token issuer from ${path}`);
  }
  return {
    token: parsed.token,
    refreshAt: kiloChatRefreshAt(Date.now(), Date.parse(parsed.expiresAt)),
  };
}

function createTokenCache(path: string, requiredIssuer?: TokenIssuer) {
  let cached: CachedToken | null = null;
  let inflight: Promise<CachedToken> | null = null;
  let failedAt = 0;
  let generation = 0;

  function invalidate() {
    generation += 1;
    cached = null;
    inflight = null;
    failedAt = 0;
  }

  async function get(): Promise<string> {
    if (cached !== null && Date.now() < cached.refreshAt) return cached.token;
    const requested = generation;
    if (inflight === null) {
      if (failedAt && Date.now() - failedAt < RETRY_BACKOFF_MS) {
        throw new Error('Token fetch on cooldown after recent failure');
      }
      inflight = fetchToken(path, requiredIssuer)
        .then(entry => {
          if (requested === generation) {
            cached = entry;
            failedAt = 0;
          }
          return entry;
        })
        .catch(error => {
          if (requested === generation) failedAt = Date.now();
          throw error;
        })
        .finally(() => {
          if (requested === generation) inflight = null;
        });
    }
    try {
      const entry = await inflight;
      return requested === generation ? entry.token : get();
    } catch (error) {
      if (requested !== generation) return get();
      throw error;
    }
  }

  return { get, invalidate };
}

const chat = createTokenCache('/api/kilo-chat/token');
const event = createTokenCache('/api/kilo-chat/event-token', 'uts');
let chatIssuerHint: TokenIssuer | null = null;

export function getKiloChatToken(hint: TokenIssuer | null = null): Promise<string> {
  if (hint !== chatIssuerHint) {
    chatIssuerHint = hint;
    chat.invalidate();
  }
  return chat.get();
}

export function getKiloChatEventServiceToken(): Promise<string> {
  return event.get();
}

export function invalidateKiloChatToken(): void {
  chat.invalidate();
}

export function invalidateKiloChatEventServiceToken(): void {
  event.invalidate();
}

export function clearKiloChatToken(): void {
  chat.invalidate();
  event.invalidate();
}
