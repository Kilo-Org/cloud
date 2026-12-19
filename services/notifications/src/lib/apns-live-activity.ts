import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { canonicalizeApnsDeviceToken, isValidApnsDeviceToken } from './apns-device-token';

export { canonicalizeApnsDeviceToken, isValidApnsDeviceToken } from './apns-device-token';

/**
 * Token-based APNs client for Live Activity start, update, and end pushes.
 * Pure: every network hop goes through the injected `fetchFn` so unit tests
 * substitute a fake. Never logs a device token or the private key.
 */

export type ApnsCredentials = {
  teamId: string;
  keyId: string;
  /** PKCS#8 ES256 `.p8` contents, PEM-armoured. */
  privateKeyPem: string;
  /** iOS app bundle id (e.g. `com.kilocode.kiloapp`). */
  topic: string;
};

export type LiveActivityEvent = 'start' | 'update' | 'end';

// ActivityKit controls Lock Screen dismissal, not Dynamic Island retention.
const TERMINAL_SECONDS = 8;

const APNS_BASE_URL = 'https://api.push.apple.com';
const APNS_KEY_PREFIX = '-----BEGIN PRIVATE KEY-----';
const APNS_KEY_SUFFIX = '-----END PRIVATE KEY-----';

/**
 * The `ActivityAttributes` type name the widget extension declares. Push-to-start
 * uses this as `attributes-type` so iOS knows which activity to create.
 */
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = 'LiveActivityAttributes';

/**
 * Apple requires an alert on every push-to-start payload; a start without one
 * is rejected. Only Apple Watch renders the title and body — iPhone and iPad
 * show the Live Activity itself. The caller resolves the copy, so this module
 * stays a pure transport with no catalog dependency.
 */
export type LiveActivityAlert = { title: string; body: string };

const encoder = new TextEncoder();

// APNs provider tokens are valid for up to an hour. Refresh before that, and
// keep imported keys a little longer so an expiring token re-signs without
// repeating PEM decoding and key import.
const APNS_JWT_TTL_SECONDS = 45 * 60;
const APNS_KEY_TTL_SECONDS = 55 * 60;
const APNS_AUTH_CACHE_MAX_ENTRIES = 16;

type CachedApnsKey = { key: CryptoKey; loadedAtSeconds: number };
type CachedApnsJwt = { jwt: string; issuedAtSeconds: number };

const apnsKeyCache = new Map<string, CachedApnsKey>();
const apnsJwtCache = new Map<string, CachedApnsJwt>();

function setBounded<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (!cache.has(key) && cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Drop cached APNs keys and provider tokens, e.g. after rotating credentials. */
export function clearApnsAuthCache(): void {
  apnsKeyCache.clear();
  apnsJwtCache.clear();
}

async function getCachedApnsPrivateKey(
  privateKeyPem: string,
  nowSeconds: number
): Promise<CryptoKey> {
  const cached = apnsKeyCache.get(privateKeyPem);
  if (
    cached &&
    nowSeconds >= cached.loadedAtSeconds &&
    nowSeconds < cached.loadedAtSeconds + APNS_KEY_TTL_SECONDS
  ) {
    return cached.key;
  }
  const key = await importApnsPrivateKey(privateKeyPem, false);
  setBounded(
    apnsKeyCache,
    privateKeyPem,
    { key, loadedAtSeconds: nowSeconds },
    APNS_AUTH_CACHE_MAX_ENTRIES
  );
  return key;
}

/** The base64 body `pemToDer` decodes: the PEM armour and every whitespace character removed. */
export function apnsPemBody(pem: string): string {
  return pem.replace(APNS_KEY_PREFIX, '').replace(APNS_KEY_SUFFIX, '').replace(/\s/g, '');
}

function pemToDer(pem: string): Uint8Array {
  const binary = atob(apnsPemBody(pem));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Imports the APNs key exactly as signing does; signing never asks for an extractable key. */
export async function importApnsPrivateKey(pem: string, extractable: boolean): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8',
    pemToDer(pem),
    { name: 'ECDSA', namedCurve: 'P-256' },
    extractable,
    ['sign']
  );
}

/** Sign a short-lived ES256 APNs provider token (JWT). */
export async function signApnsJwt(
  credentials: ApnsCredentials,
  nowSeconds: number
): Promise<string> {
  const jwtCacheKey = `${credentials.teamId}\u0000${credentials.keyId}\u0000${credentials.privateKeyPem}`;
  const cachedJwt = apnsJwtCache.get(jwtCacheKey);
  if (
    cachedJwt &&
    nowSeconds >= cachedJwt.issuedAtSeconds &&
    nowSeconds < cachedJwt.issuedAtSeconds + APNS_JWT_TTL_SECONDS
  ) {
    return cachedJwt.jwt;
  }

  const header = bytesToBase64url(
    encoder.encode(JSON.stringify({ alg: 'ES256', kid: credentials.keyId }))
  );
  const claims = bytesToBase64url(
    encoder.encode(JSON.stringify({ iss: credentials.teamId, iat: nowSeconds }))
  );
  const signingInput = `${header}.${claims}`;

  const key = await getCachedApnsPrivateKey(credentials.privateKeyPem, nowSeconds);
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encoder.encode(signingInput)
  );
  const jwt = `${signingInput}.${bytesToBase64url(new Uint8Array(signature))}`;
  setBounded(
    apnsJwtCache,
    jwtCacheKey,
    { jwt, issuedAtSeconds: nowSeconds },
    APNS_AUTH_CACHE_MAX_ENTRIES
  );
  return jwt;
}

/**
 * APNs priority for a Live Activity push. 10 is delivered at once and counts
 * toward the iOS update budget; 5 is delivered opportunistically and does not.
 */
export type LiveActivityPriority = 5 | 10;

/**
 * Build the HTTP request shape for one Live Activity APNs push. Live Activity
 * pushes use `apns-push-type: liveactivity`, `apns-priority` 10 unless the
 * caller asks for 5, and the `.push-type.liveactivity` topic suffix. The
 * `timestamp` (Unix seconds) is what lets iOS discard an older revision that
 * arrives late. `relevance-score` orders this app's cards on the Lock Screen
 * and picks the one the Dynamic Island shows.
 */
export function buildLiveActivityApnsRequest(
  params: {
    token: string;
    contentState: Record<string, unknown>;
    credentials: ApnsCredentials;
    authorizationJwt: string;
    timestampSeconds: number;
    /**
     * Unix seconds after which iOS dims the card as out of date. A push-updated
     * card must read as unknown once its updates stop, never as current.
     */
    staleDateSeconds?: number;
    priority?: LiveActivityPriority;
    relevanceScore?: number;
  } & (
    | { event: 'start'; startAlert: LiveActivityAlert }
    | { event: 'update' }
    | { event: 'end'; dismissalDateSeconds: number }
  )
): { url: string; headers: Record<string, string>; body: string } {
  if (!isValidApnsDeviceToken(params.token)) {
    throw new Error('Invalid APNs device token');
  }
  return {
    url: `${APNS_BASE_URL}/3/device/${params.token}`,
    headers: {
      authorization: `bearer ${params.authorizationJwt}`,
      'apns-topic': `${params.credentials.topic}.push-type.liveactivity`,
      'apns-push-type': 'liveactivity',
      'apns-priority': String(params.priority ?? 10),
      'apns-expiration': '0',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      aps: {
        timestamp: params.timestampSeconds,
        event: params.event,
        // Push-to-start must name the attributes type and supply its values so
        // iOS can create the activity. Updates only replace the content-state.
        ...(params.event === 'start'
          ? {
              'attributes-type': LIVE_ACTIVITY_ATTRIBUTES_TYPE,
              attributes: {},
              alert: params.startAlert,
            }
          : {}),
        'content-state': params.contentState,
        ...(params.event !== 'end' && params.staleDateSeconds !== undefined
          ? { 'stale-date': params.staleDateSeconds }
          : {}),
        ...(params.event === 'end' ? { 'dismissal-date': params.dismissalDateSeconds } : {}),
        ...(params.relevanceScore !== undefined
          ? { 'relevance-score': params.relevanceScore }
          : {}),
      },
    }),
  };
}

export type LiveActivityApnsSendResult = {
  attempted: number;
  ok: number;
  failed: number;
};

/** Send one Live Activity push per token in parallel. */
export async function sendLiveActivityApns(params: {
  credentials: ApnsCredentials;
  tokens: readonly { token: string; event: LiveActivityEvent }[];
  contentState: Record<string, unknown>;
  /** Required by APNs on a start; resolved by the caller in the user's locale. Only starts need it. */
  startAlert?: LiveActivityAlert;
  nowSeconds: number;
  /** Snapshot ordering time, independent of the provider token's signing time. */
  timestampSeconds?: number;
  /** Unix seconds after which iOS dims a start or update as out of date. */
  staleDateSeconds?: number;
  /** APNs priority for every push of this call; 10 when absent. */
  priority?: LiveActivityPriority;
  relevanceScore?: number;
  /** Unix seconds when an ended card leaves the Lock Screen; a few seconds from now when absent. */
  dismissalDateSeconds?: number;
  /** Recheck the durable generation after signing, before each request. */
  isCurrent?: () => Promise<boolean>;
  /** Persist terminal intent after signing, before the end can reach ActivityKit. */
  beforeEnd?: (token: string) => Promise<boolean>;
  /**
   * Retire a token that can no longer reach a card: a successful end, or an
   * APNs 410 on any event. A 410 means the target is gone, so leaving the row
   * would keep every later update aimed at a card that no longer exists and
   * would keep a push-to-start from raising a new one.
   */
  onEnded?: (token: string) => Promise<void>;
  /** Record an accepted start so the same token cannot raise a second card. */
  onStarted?: (token: string) => Promise<void>;
  /** Release only an explicitly rejected end; a lost response leaves delivery uncertain. */
  onEndRejected?: (token: string) => Promise<void>;
  fetchFn?: typeof fetch;
}): Promise<LiveActivityApnsSendResult> {
  if (params.tokens.length === 0) {
    return { attempted: 0, ok: 0, failed: 0 };
  }

  const authorizationJwt = await signApnsJwt(params.credentials, params.nowSeconds);
  const fetchFn = params.fetchFn ?? fetch;

  const results = await Promise.allSettled(
    params.tokens.map(async ({ token: storedToken, event }) => {
      const token = canonicalizeApnsDeviceToken(storedToken);
      if (!isValidApnsDeviceToken(token)) {
        console.warn('Live Activity APNs send skipped: malformed device token');
        await params.onEnded?.(token);
        throw new Error('Invalid APNs device token');
      }
      if (params.isCurrent && !(await params.isCurrent())) return false;
      if (event === 'end' && params.beforeEnd && !(await params.beforeEnd(token))) return false;
      const eventParams =
        event === 'end'
          ? {
              event,
              dismissalDateSeconds:
                params.dismissalDateSeconds ?? Math.floor(Date.now() / 1000) + TERMINAL_SECONDS,
            }
          : event === 'update'
            ? { event }
            : params.startAlert === undefined
              ? null
              : { event, startAlert: params.startAlert };
      if (eventParams === null) throw new Error('A push-to-start needs an alert');
      const request = buildLiveActivityApnsRequest({
        token,
        ...eventParams,
        contentState: params.contentState,
        credentials: params.credentials,
        authorizationJwt,
        timestampSeconds: params.timestampSeconds ?? params.nowSeconds,
        staleDateSeconds: params.staleDateSeconds,
        priority: params.priority,
        relevanceScore: params.relevanceScore,
      });
      const response = await fetchFn(request.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
      });
      if (!response.ok) {
        // A 410 confirms an inactive target on every event, not a live activity
        // that can recover. Retire it, or later updates keep missing and no
        // start is ever allowed to replace the card they cannot reach.
        if (response.status === 410) await params.onEnded?.(token);
        else if (event === 'end') await params.onEndRejected?.(token);
        throw new Error(`APNs rejected the push with status ${response.status}`);
      }
      if (event === 'end') {
        await params.onEnded?.(token);
      } else if (event === 'start') {
        await params.onStarted?.(token);
      }
      return true;
    })
  );

  const ok = results.filter(result => result.status === 'fulfilled' && result.value).length;
  const failed = results.filter(result => result.status === 'rejected').length;
  return { attempted: ok + failed, ok, failed };
}
