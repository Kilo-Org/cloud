'use client';

import { WebSocketAuthError } from '@kilocode/event-service';
import { kiloChatTokenResponseSchema } from '@/lib/kilo-chat/token-schema';

type CachedToken = {
  token: string;
  refreshAt: number;
};

/**
 * One mint's lifecycle. `unauthenticated` is terminal: the session cannot mint
 * a token, so retrying only hammers the endpoint until `invalidate()`.
 * `staleRefusals` counts 401s in the current failure streak.
 */
type TokenState =
  | { kind: 'idle' }
  | ({ kind: 'cached' } & CachedToken)
  | { kind: 'backoff'; retryAt: number; failures: number; staleRefusals: number }
  | { kind: 'unauthenticated'; error: KiloChatTokenUnauthenticatedError };

const RETRY_BACKOFF_MS = 5_000;
const MAX_RETRY_BACKOFF_MS = 5 * 60 * 1000;
/**
 * The mint answers 401 `uts_session_stale` both for a dead session and while
 * another tab's authority write is in flight, which settles within seconds.
 * Retry a 401 this many times on the normal backoff before latching.
 */
const MAX_STALE_SESSION_RETRIES = 2;
const EARLY_REFRESH_FRACTION = 1 / 6;
const MAX_EARLY_REFRESH_MS = 5 * 60 * 1000;

/** When to renew a token received at `receivedAt` that expires at `expiresAt`. */
export function kiloChatRefreshAt(receivedAt: number, expiresAt: number): number {
  const lifetime = Math.max(0, expiresAt - receivedAt);
  return expiresAt - Math.min(MAX_EARLY_REFRESH_MS, lifetime * EARLY_REFRESH_FRACTION);
}

class TokenFetchError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAt: number
  ) {
    super(message);
  }
}

/** The session cannot mint a token; retrying cannot succeed until sign-in. */
class KiloChatTokenUnauthenticatedError extends Error {}

async function fetchToken(path: string, requireIssuer: boolean): Promise<CachedToken> {
  const res = await fetch(path, { method: 'POST' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const retryAfter = res.headers.get('Retry-After');
    const delayMs = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
    const retryAt = Date.now() + (Number.isSafeInteger(delayMs) ? delayMs : 0);
    throw new TokenFetchError(
      `Failed to fetch kilo-chat token: ${res.status} ${body}`,
      res.status,
      retryAt
    );
  }
  const data: unknown = await res.json();
  const parsed = kiloChatTokenResponseSchema.parse(data);
  if (requireIssuer && parsed.issuer === undefined) {
    throw new Error(`Unexpected token issuer from ${path}`);
  }
  return {
    token: parsed.token,
    refreshAt: kiloChatRefreshAt(Date.now(), Date.parse(parsed.expiresAt)),
  };
}

function nextState(previous: TokenState, error: unknown): TokenState {
  const status = error instanceof TokenFetchError ? error.status : null;
  const staleRefusals =
    (previous.kind === 'backoff' ? previous.staleRefusals : 0) + (status === 401 ? 1 : 0);
  if (
    error instanceof TokenFetchError &&
    (status === 403 || staleRefusals > MAX_STALE_SESSION_RETRIES)
  ) {
    return { kind: 'unauthenticated', error: new KiloChatTokenUnauthenticatedError(error.message) };
  }
  const failures = previous.kind === 'backoff' ? previous.failures + 1 : 1;
  const delayMs = Math.min(MAX_RETRY_BACKOFF_MS, RETRY_BACKOFF_MS * 2 ** (failures - 1));
  const retryAt = Math.max(
    Date.now() + delayMs,
    error instanceof TokenFetchError ? error.retryAt : 0
  );
  return { kind: 'backoff', retryAt, failures, staleRefusals };
}

function createTokenCache(path: string, requireIssuer = false) {
  let state: TokenState = { kind: 'idle' };
  let inflight: Promise<CachedToken> | null = null;
  let generation = 0;

  function invalidate() {
    generation += 1;
    state = { kind: 'idle' };
    inflight = null;
  }

  async function get(): Promise<string> {
    if (state.kind === 'cached' && Date.now() < state.refreshAt) return state.token;
    if (state.kind === 'unauthenticated') throw state.error;
    const requested = generation;
    if (inflight === null) {
      if (state.kind === 'backoff' && Date.now() < state.retryAt) {
        throw new Error('Token fetch on cooldown after recent failure');
      }
      inflight = fetchToken(path, requireIssuer)
        .then(entry => {
          if (requested === generation) state = { kind: 'cached', ...entry };
          return entry;
        })
        .catch(error => {
          if (requested !== generation) throw error;
          state = nextState(state, error);
          throw state.kind === 'unauthenticated' ? state.error : error;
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
const event = createTokenCache('/api/kilo-chat/event-token', true);

export function getKiloChatToken(): Promise<string> {
  return chat.get();
}

/**
 * A refused mint is an auth failure, not an outage: surface it as
 * `WebSocketAuthError` so `EventServiceClient` runs its single bounded recovery
 * and then stops, instead of reconnecting (and re-minting) forever.
 */
export async function getKiloChatEventServiceToken(): Promise<string> {
  try {
    return await event.get();
  } catch (error) {
    if (error instanceof KiloChatTokenUnauthenticatedError) {
      throw new WebSocketAuthError(error.message);
    }
    throw error;
  }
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
