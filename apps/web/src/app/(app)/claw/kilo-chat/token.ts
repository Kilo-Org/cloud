'use client';

/**
 * Kilo Chat token management.
 *
 * Fetches short-lived credentials from /api/kilo-chat/token (session-cookie-authed)
 * and, for the Event service, from /api/kilo-chat/event-token, caching both in
 * module scope. Chat may carry the legacy Kilo JWT or a UTS access token,
 * depending on `KILO_CHAT_TOKEN_ISSUER`; Event always takes the legacy JWT its
 * reader verifies. While Chat is legacy too, one mint serves both clients.
 *
 * Every mode change advances a generation. A request remembers the generation it
 * started in: it may publish only while that generation is current, and a caller
 * that resumes after a change starts again rather than using the old result. A
 * rejected token instead advances only its own client's epoch, so the other
 * client keeps its credential and the mode fence stays untouched.
 */

import { kiloChatTokenResponseSchema } from '@/lib/kilo-chat/token-schema';

type TokenIssuer = 'legacy' | 'uts';

type CachedToken = {
  token: string;
  refreshAt: number;
  /**
   * What this mint issued. `unknown` for the untagged legacy Chat mint (main's exact wire shape)
   * and for a server that predates the issuer field.
   */
  issuer: TokenIssuer | 'unknown';
  /** Only on an Event mint: what the Chat mint currently issues in this deployment. */
  chatIssuer?: TokenIssuer;
  /** The Chat fence when this mint was accepted; a later Chat rejection forbids re-sharing it. */
  chatEpochAt: number;
  /** The Event fence when this mint was accepted; a later Event rejection forbids re-sharing it. */
  eventEpochAt: number;
};

let chatCache: CachedToken | null = null;
let eventCache: CachedToken | null = null;
let inflightChat: Promise<string> | null = null;
let inflightEvent: Promise<string> | null = null;
let chatFailedAt: number = 0;
let eventFailedAt: number = 0;
/** Which mint this deployment currently selects for Chat, as the server last told the client. */
let currentHint: TokenIssuer | null = null;
/** Bumped on every mode change and on an explicit clear; stale work cannot publish across it. */
let generation: number = 0;
/**
 * Per-client invalidation fences. A rejected token is dropped on its own client only: these bump
 * without touching `generation`, `currentHint` or the other client's cache, so a stale flight of
 * the invalidated client cannot publish into the fresh one while mode transitions stay intact.
 */
let chatEpoch: number = 0;
let eventEpoch: number = 0;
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

async function fetchToken(
  path: string
): Promise<Omit<CachedToken, 'chatEpochAt' | 'eventEpochAt'>> {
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

function loadChat(flightGeneration: number): Promise<string> {
  if (inflightChat === null) {
    enforceCooldown(chatFailedAt);
    const epoch = chatEpoch;
    inflightChat = fetchToken('/api/kilo-chat/token')
      .then(entry => {
        if (flightGeneration === generation && epoch === chatEpoch) {
          chatCache = { ...entry, chatEpochAt: chatEpoch, eventEpochAt: eventEpoch };
          chatFailedAt = 0;
        }
        return entry.token;
      })
      .catch(error => {
        if (flightGeneration === generation && epoch === chatEpoch) chatFailedAt = Date.now();
        throw error;
      })
      .finally(() => {
        if (flightGeneration === generation && epoch === chatEpoch) inflightChat = null;
      });
  }
  return inflightChat;
}

function loadEvent(flightGeneration: number): Promise<string> {
  if (inflightEvent === null) {
    enforceCooldown(eventFailedAt);
    const epoch = eventEpoch;
    inflightEvent = fetchToken('/api/kilo-chat/event-token')
      .then(entry => {
        // The Event reader verifies only the legacy JWT. Anything else is refused rather than
        // handed to a client that cannot use it.
        if (entry.issuer !== 'legacy') throw new Error('Event token was not a legacy token');
        if (flightGeneration === generation && epoch === eventEpoch) {
          eventCache = { ...entry, chatEpochAt: chatEpoch, eventEpochAt: eventEpoch };
          eventFailedAt = 0;
        }
        return entry.token;
      })
      .catch(error => {
        if (flightGeneration === generation && epoch === eventEpoch) eventFailedAt = Date.now();
        throw error;
      })
      .finally(() => {
        if (flightGeneration === generation && epoch === eventEpoch) inflightEvent = null;
      });
  }
  return inflightEvent;
}

/**
 * The server hint picks whether a cold start may join the other client's in-flight mint. It never
 * decides which token a client may use: the mint's explicit issuer fields still gate every share.
 * A hint change also advances the generation and drops both caches, so a token minted under the
 * previous mode never satisfies a client that asked under the new one.
 */
function applyHint(hint: TokenIssuer | null): void {
  if (hint === currentHint) return;
  currentHint = hint;
  generation += 1;
  chatCache = null;
  eventCache = null;
  inflightChat = null;
  inflightEvent = null;
  chatFailedAt = 0;
  eventFailedAt = 0;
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
 * Drops only the Chat credential after the Chat service rejected it (e.g. 401/403): its cache,
 * its in-flight mint and its cooldown. The Event cache, the mode hint and the generation fence
 * stay as they are, so a stale Chat flight cannot publish over the fresh one.
 */
export function invalidateKiloChatToken(): void {
  chatEpoch += 1;
  chatCache = null;
  inflightChat = null;
  chatFailedAt = 0;
}

/**
 * Drops only the Event credential after the Event service rejected it (e.g. 401/403): its cache,
 * its in-flight mint and its cooldown. The Chat cache, the mode hint and the generation fence
 * stay as they are.
 */
export function invalidateKiloChatEventServiceToken(): void {
  eventEpoch += 1;
  eventCache = null;
  inflightEvent = null;
  eventFailedAt = 0;
}

/**
 * Clears both in-memory caches so the next Chat and Event calls refetch. A dependent service
 * that rejected a token uses the per-client invalidation above; this full reset is for a caller
 * that cannot attribute the rejection to one client (and for tests).
 */
export function clearKiloChatToken(): void {
  generation += 1;
  chatEpoch += 1;
  eventEpoch += 1;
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
 * mints Chat legacy. Under an explicit UTS hint no Event result is ever a Chat credential.
 */
export async function getKiloChatToken(hint: TokenIssuer | null = null): Promise<string> {
  applyHint(hint);
  const requested = generation;
  if (isFresh(chatCache)) return chatCache.token;
  // One mint serves both clients only while Chat is off (legacy). Under a hint that explicitly
  // says UTS, an Event result is never a Chat credential whatever it labels `chatIssuer`: Chat
  // asks its own REST mint and propagates its refusal.
  if (hint !== 'uts') {
    if (hint === 'legacy' && inflightEvent !== null) {
      await settle(inflightEvent);
      if (requested !== generation) return getKiloChatToken(currentHint);
      if (
        isFresh(eventCache) &&
        eventCache.chatIssuer === 'legacy' &&
        eventCache.chatEpochAt === chatEpoch
      ) {
        chatCache = { ...eventCache, chatEpochAt: chatEpoch };
        return chatCache.token;
      }
      return startChat(requested);
    }
    if (
      isFresh(eventCache) &&
      eventCache.chatIssuer === 'legacy' &&
      eventCache.chatEpochAt === chatEpoch
    ) {
      chatCache = { ...eventCache, chatEpochAt: chatEpoch };
      return chatCache.token;
    }
  }
  return startChat(requested);
}

/**
 * The Event service's legacy credential. It keeps working when the Chat mint is opted into UTS
 * or refuses; it never returns a Chat UTS token and never turns a failed Chat mint into legacy.
 * The off Chat mint keeps main's untagged wire shape, so an untagged Chat entry is a legacy JWT.
 */
export async function getKiloChatEventServiceToken(
  hint: TokenIssuer | null = null
): Promise<string> {
  applyHint(hint);
  const requested = generation;
  if (isFresh(eventCache)) return eventCache.token;
  // The off wire shape is main's unchanged `token`, `expiresAt`, `userId` with no `issuer`, so an
  // untagged Chat entry is the legacy JWT. Only the new UTS result names itself `uts`, and that
  // one is never handed to Event.
  if (hint === 'legacy' && inflightChat !== null) {
    await settle(inflightChat);
    if (requested !== generation) return getKiloChatEventServiceToken(currentHint);
    if (isFresh(chatCache) && chatCache.issuer !== 'uts' && chatCache.eventEpochAt === eventEpoch) {
      eventCache = { ...chatCache, chatIssuer: 'legacy', eventEpochAt: eventEpoch };
      return eventCache.token;
    }
    return startEvent(requested);
  }
  if (isFresh(chatCache) && chatCache.issuer !== 'uts' && chatCache.eventEpochAt === eventEpoch) {
    eventCache = { ...chatCache, chatIssuer: 'legacy', eventEpochAt: eventEpoch };
    return eventCache.token;
  }
  return startEvent(requested);
}

async function startChat(requested: number): Promise<string> {
  try {
    const token = await loadChat(requested);
    return requested === generation ? token : getKiloChatToken(currentHint);
  } catch (error) {
    if (requested !== generation) return getKiloChatToken(currentHint);
    throw error;
  }
}

async function startEvent(requested: number): Promise<string> {
  try {
    const token = await loadEvent(requested);
    return requested === generation ? token : getKiloChatEventServiceToken(currentHint);
  } catch (error) {
    if (requested !== generation) return getKiloChatEventServiceToken(currentHint);
    throw error;
  }
}
