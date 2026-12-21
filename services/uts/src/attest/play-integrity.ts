import { Buffer } from 'node:buffer';
import { fetchWithTimeout } from '@kilocode/worker-utils';
import { SignJWT, importPKCS8 } from 'jose';
import { z } from 'zod';
import { readBoundedText } from '../request-body';

/**
 * Google Play Integrity (design 5.5): UTS sends the app's integrity token to Google's
 * `decodeIntegrityToken` with an access token of its own service account, then checks the decoded
 * verdict. One decode costs one call of the project's daily Play Integrity quota, so a caller
 * decodes each code's token once (src/attest/gate.ts). Google's answers are read through zod; a
 * refusal names the rule that failed, never a value from the verdict.
 */

/** Where the decode and the service account's token exchange go. */
export type PlayIntegrityEndpoints = { tokenUri: string; apiBase: string };

/** Google's endpoints, the only ones a deployed environment uses. */
export const GOOGLE_PLAY_INTEGRITY_ENDPOINTS: PlayIntegrityEndpoints = {
  tokenUri: 'https://oauth2.googleapis.com/token',
  apiBase: 'https://playintegrity.googleapis.com/v1',
};

/** The fields UTS uses of a Google service-account key file (JSON). */
export const ServiceAccountKeySchema = z
  .looseObject({
    type: z.literal('service_account'),
    client_email: z.email(),
    private_key_id: z.string().regex(/^[0-9a-f]{40}$/),
    private_key: z.string().startsWith('-----BEGIN PRIVATE KEY-----'),
  })
  .transform(key => ({
    clientEmail: key.client_email,
    privateKeyId: key.private_key_id,
    privateKeyPem: key.private_key,
  }));
export type ServiceAccountKey = z.output<typeof ServiceAccountKeySchema>;

/** Cloudflare Workers `federated_credentials` (`provider: "gcp"`) binding shape. */
export type PlayIntegrityFederatedBinding = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

export type PlayIntegrityAuth =
  | { kind: 'federated'; binding: PlayIntegrityFederatedBinding }
  | { kind: 'service_account_key'; key: ServiceAccountKey };

const PLAY_INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity';
/** Each Google call is given up after this long. */
const GOOGLE_CALL_TIMEOUT_MS = 4_000;
/** Google's answers are small documents; a larger body is never held whole in memory. */
const GOOGLE_TOKEN_MAX_BYTES = 16 * 1024;
const GOOGLE_DECODE_MAX_BYTES = 64 * 1024;
/** A cached access token is replaced this long before it expires. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const AccessTokenResponseSchema = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/**
 * The parts of the decoded verdict UTS checks (Play Integrity `TokenPayloadExternal`). A verdict
 * without them does not pass.
 */
const TokenPayloadSchema = z.looseObject({
  requestDetails: z.looseObject({
    requestPackageName: z.string(),
    requestHash: z.string().optional(),
    timestampMillis: z
      .string()
      .regex(/^[0-9]{1,16}$/)
      .transform(Number),
  }),
  appIntegrity: z.looseObject({
    appRecognitionVerdict: z.string(),
    packageName: z.string().optional(),
    certificateSha256Digest: z.array(z.string()).optional(),
  }),
  deviceIntegrity: z.looseObject({
    deviceRecognitionVerdict: z.array(z.string()).optional(),
  }),
});
export type PlayVerdict = z.output<typeof TokenPayloadSchema>;

const DecodeResponseSchema = z.looseObject({ tokenPayloadExternal: z.unknown() });

export type PlayDecodeResult =
  | { status: 'decoded'; verdict: PlayVerdict }
  /** Google refused the token, or its verdict lacks a part UTS checks. */
  | { status: 'invalid_token' }
  /** A retry may succeed: UTS's credential was refused, the quota is spent, or Google failed. */
  | { status: 'unavailable'; reason: 'credential' | 'quota' | 'upstream' };

export type PlayDecode = (integrityToken: string) => Promise<PlayDecodeResult>;

/**
 * One request is exchanging. Plain data, never a promise: another request must not await this
 * request's I/O, which a cancelled request leaves unsettled for good. The owner stamps `aliveAt`
 * while it runs, so a waiter sees a cancelled owner go stale.
 */
type PendingToken = { state: 'pending'; aliveAt: number };
type CachedToken = { state: 'ready'; token: string; refreshAt: number } | PendingToken;

/**
 * Access tokens per isolate, by token endpoint and key id. Concurrent cold requests share one
 * exchange; a failed exchange leaves no entry, so the next request tries again.
 */
const accessTokens = new Map<string, CachedToken>();
/** How often a running owner stamps its entry, and how old a stamp counts as an abandoned owner. */
const OWNER_HEARTBEAT_MS = 250;
const OWNER_STALE_MS = 1_000;
/** How often a waiter looks at the entry again. */
const WAITER_POLL_MS = 5;

async function exchangeAccessToken(
  key: ServiceAccountKey,
  endpoints: PlayIntegrityEndpoints,
  fetcher: typeof fetch,
  nowMs: number
): Promise<{ token: string; refreshAt: number }> {
  const assertion = await new SignJWT({ scope: PLAY_INTEGRITY_SCOPE })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: key.privateKeyId })
    .setIssuer(key.clientEmail)
    .setAudience(endpoints.tokenUri)
    .setIssuedAt(Math.floor(nowMs / 1000))
    .setExpirationTime(Math.floor(nowMs / 1000) + 3600)
    .sign(await importPKCS8(key.privateKeyPem, 'RS256'));
  const response = await fetchWithTimeout(
    fetcher,
    endpoints.tokenUri,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      // A redirect must never re-POST the JWT assertion to another origin. Workerd rejects
      // the error redirect mode before sending, so `manual` surfaces a redirect as a 3xx
      // answer, which is refused here instead of being followed.
      redirect: 'manual',
    },
    GOOGLE_CALL_TIMEOUT_MS
  );
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`token endpoint answered ${response.status}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`token endpoint answered ${response.status}`);
  }
  const text = await readBoundedText(response.body, GOOGLE_TOKEN_MAX_BYTES);
  if (text === null) throw new Error('token endpoint answered an oversized body');
  const body = AccessTokenResponseSchema.parse(JSON.parse(text));
  return {
    token: body.access_token,
    refreshAt: nowMs + body.expires_in * 1000 - TOKEN_REFRESH_MARGIN_MS,
  };
}

async function accessToken(
  key: ServiceAccountKey,
  endpoints: PlayIntegrityEndpoints,
  fetcher: typeof fetch,
  now: () => number
): Promise<string> {
  const cacheKey = `${endpoints.tokenUri} ${key.privateKeyId}`;
  // A waiter polls a running owner's entry until it turns ready. It runs the exchange itself only
  // when the entry is gone (the owner failed) or its owner went stale (cancelled); if its own
  // deadline expires while a live owner is still heartbeating, it fails retryably instead of
  // overwriting the live owner and starting a duplicate exchange.
  const deadline = now() + GOOGLE_CALL_TIMEOUT_MS;
  for (;;) {
    const nowMs = now();
    const cached = accessTokens.get(cacheKey);
    if (cached?.state === 'ready' && cached.refreshAt > nowMs) return cached.token;
    if (cached?.state !== 'pending' || nowMs - cached.aliveAt >= OWNER_STALE_MS) {
      break;
    }
    if (nowMs >= deadline) throw new Error('token exchange timed out');
    await scheduler.wait(WAITER_POLL_MS);
  }
  const startedAt = now();
  const entry: PendingToken = { state: 'pending', aliveAt: startedAt };
  accessTokens.set(cacheKey, entry);
  const heartbeat = setInterval(() => {
    const tickNow = now();
    if (accessTokens.get(cacheKey) !== entry || tickNow >= startedAt + GOOGLE_CALL_TIMEOUT_MS) {
      clearInterval(heartbeat);
      return;
    }
    entry.aliveAt = tickNow;
  }, OWNER_HEARTBEAT_MS);
  try {
    const fresh = await exchangeAccessToken(key, endpoints, fetcher, startedAt);
    // A waiter that took over keeps its own result.
    if (accessTokens.get(cacheKey) === entry) {
      accessTokens.set(cacheKey, { state: 'ready', ...fresh });
    }
    return fresh.token;
  } catch (error) {
    if (accessTokens.get(cacheKey) === entry) accessTokens.delete(cacheKey);
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

/** Drops a cached token Google refused, unless a newer one replaced it already. */
function dropAccessToken(key: ServiceAccountKey, endpoints: PlayIntegrityEndpoints, token: string) {
  const cacheKey = `${endpoints.tokenUri} ${key.privateKeyId}`;
  const cached = accessTokens.get(cacheKey);
  if (cached?.state === 'ready' && cached.token === token) accessTokens.delete(cacheKey);
}

/**
 * Per isolate, by decode URL: until when Google's last 429 asked UTS to wait. While it lasts the
 * port answers `quota` without a call, so a spent project quota is not hammered by every sign-in.
 */
const quotaUntil = new Map<string, number>();
/** The wait after a 429 without a usable `Retry-After`, and the longest `Retry-After` honoured. */
const QUOTA_COOLDOWN_MS = 60_000;
const MAX_QUOTA_COOLDOWN_MS = 300_000;

/** Exported for the tests: forget every cached access token and quota cooldown. */
export function clearAccessTokens(): void {
  accessTokens.clear();
  quotaUntil.clear();
}

/** The decode port for one Play Integrity credential (GCP WIF binding or service-account key) and package. */
export function playIntegrityDecoder(deps: {
  auth: PlayIntegrityAuth;
  packageName: string;
  endpoints: PlayIntegrityEndpoints;
  fetcher: typeof fetch;
  now: () => number;
}): PlayDecode {
  const url = `${deps.endpoints.apiBase}/${encodeURIComponent(deps.packageName)}:decodeIntegrityToken`;
  return async integrityToken => {
    const waitUntil = quotaUntil.get(url);
    if (waitUntil !== undefined && waitUntil > deps.now()) {
      return { status: 'unavailable', reason: 'quota' };
    }
    let token: string | null = null;
    if (deps.auth.kind === 'service_account_key') {
      try {
        token = await accessToken(deps.auth.key, deps.endpoints, deps.fetcher, deps.now);
      } catch (error) {
        console.error(
          JSON.stringify({
            event: 'uts.attestation.google_token_failed',
            error: error instanceof Error ? error.name : 'unknown',
          })
        );
        return { status: 'unavailable', reason: 'credential' };
      }
    }
    const headers: Record<string, string> =
      token === null
        ? { 'Content-Type': 'application/json' }
        : { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const { auth } = deps;
    const transport: typeof fetch =
      auth.kind === 'federated' ? (input, init) => auth.binding.fetch(input, init) : deps.fetcher;
    let response: Response;
    try {
      response = await fetchWithTimeout(
        transport,
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ integrityToken }),
          // A redirect must never re-POST the bearer-headed body to another origin. Workerd
          // rejects the error redirect mode before sending, so `manual` surfaces a redirect
          // as a 3xx answer, which is refused below instead of being followed.
          redirect: 'manual',
        },
        GOOGLE_CALL_TIMEOUT_MS
      );
    } catch (error) {
      const federatedCode =
        auth.kind === 'federated' && error instanceof Error
          ? (/^(gcp_[a-z0-9_]+)/.exec(error.message)?.[1] ?? null)
          : null;
      console.error(
        JSON.stringify({
          event: 'uts.attestation.play_decode_failed',
          error: error instanceof Error ? error.name : 'unknown',
          ...(federatedCode !== null ? { code: federatedCode } : {}),
        })
      );
      if (
        federatedCode !== null &&
        (federatedCode.endsWith('_denied') || federatedCode === 'gcp_identity_provider_invalid')
      ) {
        return { status: 'unavailable', reason: 'credential' };
      }
      return { status: 'unavailable', reason: 'upstream' };
    }
    // Every non-200 answer is decided by its status alone: cancel the unread body before
    // returning so the call timeout clears instead of pinning for the full bound.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      console.error(
        JSON.stringify({ event: 'uts.attestation.play_decode_status', status: response.status })
      );
      return { status: 'unavailable', reason: 'upstream' };
    }
    if (response.status === 400) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'invalid_token' };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      console.error(
        JSON.stringify({ event: 'uts.attestation.play_decode_status', status: response.status })
      );
      if (response.status === 401 || response.status === 403) {
        if (deps.auth.kind === 'service_account_key' && token !== null) {
          dropAccessToken(deps.auth.key, deps.endpoints, token);
        }
        return { status: 'unavailable', reason: 'credential' };
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('Retry-After') ?? '');
        const cooldown =
          Number.isInteger(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, MAX_QUOTA_COOLDOWN_MS)
            : QUOTA_COOLDOWN_MS;
        quotaUntil.set(url, deps.now() + cooldown);
        return { status: 'unavailable', reason: 'quota' };
      }
      return { status: 'unavailable', reason: 'upstream' };
    }
    // The call timeout covers the body too. A transport failure, a timeout or an abort while
    // reading it leaves the verdict unknown: answer `unavailable` so the gate releases the claim
    // and the client retries. Only a completed HTTP 200 whose body is not the expected document
    // is an invalid token.
    let body: string;
    try {
      const bounded = await readBoundedText(response.body, GOOGLE_DECODE_MAX_BYTES);
      if (bounded === null) {
        console.error(
          JSON.stringify({ event: 'uts.attestation.play_decode_status', status: 'oversized' })
        );
        return { status: 'unavailable', reason: 'upstream' };
      }
      body = bounded;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'uts.attestation.play_decode_failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
      return { status: 'unavailable', reason: 'upstream' };
    }
    let document: unknown;
    try {
      document = JSON.parse(body);
    } catch {
      return { status: 'invalid_token' };
    }
    const decoded = DecodeResponseSchema.safeParse(document);
    const verdict = TokenPayloadSchema.safeParse(decoded.data?.tokenPayloadExternal);
    return verdict.success
      ? { status: 'decoded', verdict: verdict.data }
      : { status: 'invalid_token' };
  };
}

/** The verdict a genuine Play build of the app on a genuine device gets. */
export type PlayExpectation = {
  packageName: string;
  /** The SHA-256 of each accepted app signing certificate. */
  certificateDigests: readonly Uint8Array[];
};

export type PlayRefusal =
  | 'request_hash_mismatch'
  | 'package_mismatch'
  | 'stale'
  | 'app_not_recognized'
  | 'certificate_mismatch'
  | 'device_integrity';

/** How old a verdict may be, and how far ahead of this clock. */
const VERDICT_MAX_AGE_MS = 5 * 60 * 1000;
const VERDICT_MAX_SKEW_MS = 60 * 1000;

/**
 * A SHA-256 digest as configured or as Google sends it: 64 hex digits (with or without colons, as
 * the Play Console shows them) or base64 (Google's base64url, with or without padding). Null for
 * anything that is not 32 bytes.
 */
export function parseCertificateDigest(value: string): Uint8Array | null {
  const trimmed = value.trim();
  const hex = trimmed.replaceAll(':', '');
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return new Uint8Array(Buffer.from(hex, 'hex'));
  if (!/^[A-Za-z0-9_+/-]{43}=?$/.test(trimmed)) return null;
  const bytes = new Uint8Array(Buffer.from(trimmed.replace(/=$/, ''), 'base64url'));
  return bytes.length === 32 ? bytes : null;
}

/**
 * Checks a decoded verdict: bound to `requestHash` (a standard request), for the package, recent,
 * `PLAY_RECOGNIZED`, signed with an accepted certificate, and `MEETS_DEVICE_INTEGRITY`.
 */
export function checkPlayVerdict(
  verdict: PlayVerdict,
  expected: PlayExpectation & { requestHash: string },
  nowMs: number
): { status: 'verified' } | { status: 'refused'; reason: PlayRefusal } {
  const refused = (reason: PlayRefusal) => ({ status: 'refused', reason }) as const;
  if (verdict.requestDetails.requestHash !== expected.requestHash) {
    return refused('request_hash_mismatch');
  }
  if (
    verdict.requestDetails.requestPackageName !== expected.packageName ||
    verdict.appIntegrity.packageName !== expected.packageName
  ) {
    return refused('package_mismatch');
  }
  const age = nowMs - verdict.requestDetails.timestampMillis;
  if (age > VERDICT_MAX_AGE_MS || age < -VERDICT_MAX_SKEW_MS) return refused('stale');
  if (verdict.appIntegrity.appRecognitionVerdict !== 'PLAY_RECOGNIZED') {
    return refused('app_not_recognized');
  }
  const accepted = new Set(
    expected.certificateDigests.map(digest => Buffer.from(digest).toString('hex'))
  );
  const signedWithAccepted = (verdict.appIntegrity.certificateSha256Digest ?? []).some(value => {
    const digest = parseCertificateDigest(value);
    return digest !== null && accepted.has(Buffer.from(digest).toString('hex'));
  });
  if (!signedWithAccepted) return refused('certificate_mismatch');
  if (!verdict.deviceIntegrity.deviceRecognitionVerdict?.includes('MEETS_DEVICE_INTEGRITY')) {
    return refused('device_integrity');
  }
  return { status: 'verified' };
}
