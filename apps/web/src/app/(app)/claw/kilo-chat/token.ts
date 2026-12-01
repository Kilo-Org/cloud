'use client';

/**
 * Kilo Chat token management.
 *
 * Fetches short-lived credentials from /api/kilo-chat/token (session-cookie-authed)
 * and, for the Event service, from /api/kilo-chat/event-token, caching both in
 * module scope. Chat may carry the legacy Kilo JWT or a UTS access token,
 * depending on `KILO_CHAT_TOKEN_ISSUER`; Event always takes the legacy JWT its
 * reader verifies. While Chat is legacy too, one mint serves both clients.
 */

import { kiloChatTokenResponseSchema } from '@/lib/kilo-chat/token-schema';

type TokenIssuer = 'legacy' | 'uts';

type CachedToken = {
  token: string;
  refreshAt: number;
  /** What this mint issued; `unknown` for a server that predates the issuer field. */
  issuer: TokenIssuer | 'unknown';
  /** Only on an Event mint: what the Chat mint currently issues in this deployment. */
  chatIssuer?: TokenIssuer;
};

let chatCache: CachedToken | null = null;
let eventCache: CachedToken | null = null;
let inflightChat: Promise<string> | null = null;
let inflightEvent: Promise<string> | null = null;
let chatFailedAt: number = 0;
let eventFailedAt: number = 0;
/** Which mint this deployment currently selects for Chat, as the server last told the client. */
let currentHint: TokenIssuer | null = null;
const RETRY_BACKOFF_MS = 5_000;
/**
 * Refresh this fraction of the issued token's lifetime before it expires, bounded by five
 * minutes. The legacy one-hour token keeps its five-minute buffer; a ten-minute UTS token renews
 * 100 seconds before expiry instead of on nearly every call.
 */
const EARLY_REFRESH_FRACTION = 1 / 6;
const MAX_EARLY_REFRESH_MS = 5 * 60 * 1000;

/** When to renew a token received at `receivedAt` that expires at `expiresAt`. */
export function kiloChatRefreshAt(receivedAt: number, expiresAt: number): number {
  const lifetime = Math.max(0, expiresAt - receivedAt);
  return expiresAt - Math.min(MAX_EARLY_REFRESH_MS, lifetime * EARLY_REFRESH_FRACTION);
}

function isFresh(entry: CachedToken | null): entry is CachedToken {
  return entry !== null && Date.now() < entry.refreshAt;
}

function enforceCooldown(failedAt: number): void {
  if (failedAt && Date.now() - failedAt < RETRY_BACKOFF_MS) {
    throw new Error('Token fetch on cooldown after recent failure');
  }
}

async function fetchToken(path: string): Promise<CachedToken> {
  const res = await fetch(path, { method: 'POST' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Failed to fetch kilo-chat token: ${res.status} ${body}`);
  }
  const data: unknown = await res.json();
  const parsed = kiloChatTokenResponseSchema.parse(data);
  const receivedAt = Date.now();
  return {
    token: parsed.token,
    refreshAt: kiloChatRefreshAt(receivedAt, new Date(parsed.expiresAt).getTime()),
    issuer: parsed.issuer ?? 'unknown',
    ...(parsed.chatIssuer === undefined ? {} : { chatIssuer: parsed.chatIssuer }),
  };
}

function loadChat(): Promise<string> {
  if (inflightChat === null) {
    enforceCooldown(chatFailedAt);
    inflightChat = fetchToken('/api/kilo-chat/token')
      .then(entry => {
        chatCache = entry;
        chatFailedAt = 0;
        return entry.token;
      })
      .catch(error => {
        chatFailedAt = Date.now();
        throw error;
      })
      .finally(() => {
        inflightChat = null;
      });
  }
  return inflightChat;
}

function loadEvent(): Promise<string> {
  if (inflightEvent === null) {
    enforceCooldown(eventFailedAt);
    inflightEvent = fetchToken('/api/kilo-chat/event-token')
      .then(entry => {
        // The Event reader verifies only the legacy JWT. Anything else is refused rather than
        // handed to a client that cannot use it.
        if (entry.issuer !== 'legacy') throw new Error('Event token was not a legacy token');
        eventCache = entry;
        eventFailedAt = 0;
        return entry.token;
      })
      .catch(error => {
        eventFailedAt = Date.now();
        throw error;
      })
      .finally(() => {
        inflightEvent = null;
      });
  }
  return inflightEvent;
}

/** Waits for an in-flight request; its failure belongs to its own endpoint only. */
async function settle(promise: Promise<string>): Promise<void> {
  try {
    await promise;
  } catch {
    // The other client's refusal never fails this one; it falls through to its own mint.
  }
}

/**
 * The server hint picks whether a cold start may join the other client's in-flight mint. It never
 * decides which token a client may use: the mint's explicit issuer fields still gate every share.
 * A hint change also drops both caches, so a token minted under the previous mode never satisfies
 * a client that asked under the new one.
 */
function applyHint(hint: TokenIssuer | null): void {
  if (hint === currentHint) return;
  currentHint = hint;
  chatCache = null;
  eventCache = null;
  inflightChat = null;
  inflightEvent = null;
  chatFailedAt = 0;
  eventFailedAt = 0;
}

/**
 * Clears both in-memory caches so the next Chat and Event calls refetch. Call this when a
 * dependent service rejected the token (e.g. 401/403).
 */
export function clearKiloChatToken(): void {
  chatCache = null;
  eventCache = null;
  inflightChat = null;
  inflightEvent = null;
  chatFailedAt = 0;
  eventFailedAt = 0;
}

/**
 * The Chat credential: the UTS `kilo-chat:chat.use` token when opted in, else the legacy JWT.
 * A legacy mint that the Event client already fetched is reused while the deployment still
 * mints Chat legacy; a UTS or unknown token is never served to Event from here.
 */
export async function getKiloChatToken(hint: TokenIssuer | null = null): Promise<string> {
  applyHint(hint);
  if (isFresh(chatCache)) return chatCache.token;
  if (hint === 'legacy' && inflightEvent !== null) {
    await settle(inflightEvent);
    if (isFresh(eventCache) && eventCache.chatIssuer === 'legacy') {
      chatCache = { token: eventCache.token, refreshAt: eventCache.refreshAt, issuer: 'legacy' };
      return chatCache.token;
    }
    return loadChat();
  }
  if (isFresh(eventCache) && eventCache.chatIssuer === 'legacy') {
    chatCache = { token: eventCache.token, refreshAt: eventCache.refreshAt, issuer: 'legacy' };
    return chatCache.token;
  }
  return loadChat();
}

/**
 * The Event service's legacy credential. It keeps working when the Chat mint is opted into UTS
 * or refuses; it never returns a Chat UTS token and never turns a failed Chat mint into legacy.
 */
export async function getKiloChatEventServiceToken(
  hint: TokenIssuer | null = null
): Promise<string> {
  applyHint(hint);
  if (isFresh(eventCache)) return eventCache.token;
  if (hint === 'legacy' && inflightChat !== null) {
    await settle(inflightChat);
    if (isFresh(chatCache) && chatCache.issuer === 'legacy') {
      eventCache = { ...chatCache, chatIssuer: 'legacy' };
      return eventCache.token;
    }
    return loadEvent();
  }
  if (isFresh(chatCache) && chatCache.issuer === 'legacy') {
    eventCache = { ...chatCache, chatIssuer: 'legacy' };
    return eventCache.token;
  }
  return loadEvent();
}
