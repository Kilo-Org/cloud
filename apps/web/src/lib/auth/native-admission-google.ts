import 'server-only';
import { createHash, createSign } from 'node:crypto';
import { captureMessage } from '@sentry/nextjs';
import {
  GOOGLE_PLAY_INTEGRITY_ENDPOINTS,
  GOOGLE_PLAY_INTEGRITY_SCOPE,
  GOOGLE_PLAY_INTEGRITY_TOKEN_REFRESH_MARGIN_MS,
  GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS,
  PlayIntegrityDecodeResponseSchema,
  PlayIntegrityVerdictSchema,
  ServiceAccountKeySchema,
  type ServiceAccountKey,
  type PlayIntegrityRefusal,
  hasAcceptedPlayIntegrityCertificate,
  isPlayIntegrityVerdictFresh,
  parsePlayIntegrityCertificateDigest,
} from '@kilocode/uts-contracts';
import {
  GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME,
  GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS,
  isConfirmedProductionRuntime,
} from '@kilocode/web-shared/lib/config.server';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { invalidateVercelWifAccessToken, mintVercelWifAccessToken } from '../gcp/vercel-wif-auth';
import { countAdmissionCondition } from './native-admission-counters';

/**
 * Google Play Integrity verifier.
 *
 * Calls the Play Integrity API to decode and validate a verdict token.
 * Without credentials or on a provider fault it throws, so the admission layer
 * surfaces the infrastructure fault as a 5xx instead of refusing the device.
 */

const PLAY_INTEGRITY_ENV_NAME = 'GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY';
/** The service account production impersonates through Vercel OIDC. */
const PLAY_INTEGRITY_SERVICE_ACCOUNT =
  'play-integrity-server@kilo-app-integrity.iam.gserviceaccount.com';
const PLAY_INTEGRITY_WIF = {
  serviceAccountEmail: PLAY_INTEGRITY_SERVICE_ACCOUNT,
  scopes: [GOOGLE_PLAY_INTEGRITY_SCOPE],
};

/** Abort budget for both outbound Google calls. */
const GOOGLE_FETCH_TIMEOUT_MS = 10_000;

/** Play verdicts are small JSON documents; a larger body is refused unread. */
const MAX_VERDICT_BYTES = 64 * 1024;

/**
 * Reads a response body under a byte cap before any JSON parsing, cancelling
 * on overflow. A response without a readable stream (test doubles) falls
 * back to its `json()` read.
 */
async function readBoundedVerdict(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return response.json();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_VERDICT_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Play Integrity verdict exceeded the size budget');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/**
 * Access-token cache keyed by service-account email. Google tokens are
 * reusable for about an hour, so verification mints a token only when the
 * cached one is inside the expiry margin. Concurrent cold starts share the
 * single in-flight refresh promise.
 */
const accessTokenCache = new Map<
  string,
  { token: string; refreshAt: number; inflight?: Promise<string> }
>();

/**
 * Parsed Play Integrity service-account document, memoized per raw credential
 * string. The document is a process constant until the configured string
 * changes, and re-parsing it only to read `client_email` makes every
 * cached-token admission pay a full-document parse.
 */
let serviceAccountKeyCache: { raw: string; parsed: ServiceAccountKey } | null = null;

/**
 * Parse the credential document once per raw string. A failed parse is not
 * memoized, so a malformed document throws on every call exactly as an
 * unmemoized parse would.
 */
function parseServiceAccountKey(raw: string): ServiceAccountKey {
  if (serviceAccountKeyCache?.raw === raw) {
    return serviceAccountKeyCache.parsed;
  }

  const parsed = ServiceAccountKeySchema.parse(JSON.parse(raw));
  serviceAccountKeyCache = { raw, parsed };
  return parsed;
}

/** Exported for tests: clear the cache so each test exercises a cold start. */
export function resetAccessTokenCacheForTests(): void {
  accessTokenCache.clear();
  serviceAccountKeyCache = null;
}

// Required integrity labels per the plan
const REQUIRED_INTEGRITY_LABEL = GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS.meetsDeviceIntegrity;

/**
 * Maps every canonical Play Integrity refusal to the verifier error it surfaces as. Keying on
 * `PlayIntegrityRefusal` makes a new refusal fail type checking here instead of going unmapped.
 */
const PLAY_INTEGRITY_ERROR_BY_REFUSAL = {
  token_invalid: 'INVALID_TOKEN',
  request_hash_mismatch: 'NONCE_MISMATCH',
  package_mismatch: 'PACKAGE_MISMATCH',
  stale: 'STALE',
  app_not_recognized: 'APP_NOT_RECOGNIZED',
  certificate_mismatch: 'CERT_DIGEST_MISMATCH',
  device_integrity: 'DEVICE_NOT_RECOGNIZED',
} as const satisfies Record<PlayIntegrityRefusal, string>;

export type PlayIntegrityError = (typeof PLAY_INTEGRITY_ERROR_BY_REFUSAL)[PlayIntegrityRefusal];

/**
 * Allowlisted classifications of Google's verdict for telemetry. Every value is
 * one this module names itself: the raw verdict strings and the certificate
 * digests Google returned never leave it, so a log record built from these can
 * only say which fixed bucket a proof landed in.
 */
export type PlayIntegrityAppRecognition =
  | 'play_recognized'
  | 'unrecognized_version'
  | 'unevaluated'
  | 'unknown'
  | 'missing';

export type PlayIntegrityDeviceIntegrity =
  | 'meets_device_integrity'
  | 'other_integrity_label'
  | 'no_known_label'
  | 'empty'
  | 'missing';

export type PlayIntegrityDiagnostics = {
  appRecognition: PlayIntegrityAppRecognition;
  certificatePresent: boolean;
  deviceIntegrity: PlayIntegrityDeviceIntegrity;
};

/** Google's `appRecognitionVerdict` values this module distinguishes by name. */
const PLAY_RECOGNIZED = GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS.playRecognized;
const UNRECOGNIZED_VERSION = GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS.unrecognizedVersion;
const UNEVALUATED = GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS.unevaluated;

/** Integrity labels Google may put in `deviceRecognitionVerdict`. */
const KNOWN_INTEGRITY_LABELS = [
  REQUIRED_INTEGRITY_LABEL,
  GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS.meetsBasicIntegrity,
  GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS.meetsStrongIntegrity,
  GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS.meetsVirtualIntegrity,
] as const;

function classifyAppRecognition(verdict: string | undefined): PlayIntegrityAppRecognition {
  switch (verdict) {
    case PLAY_RECOGNIZED:
      return 'play_recognized';
    case UNRECOGNIZED_VERSION:
      return 'unrecognized_version';
    case UNEVALUATED:
      return 'unevaluated';
    case undefined:
      return 'missing';
    default:
      return 'unknown';
  }
}

function classifyDeviceIntegrity(verdicts: string[] | undefined): PlayIntegrityDeviceIntegrity {
  if (!Array.isArray(verdicts)) return 'missing';
  if (verdicts.length === 0) return 'empty';
  if (verdicts.includes(REQUIRED_INTEGRITY_LABEL)) return 'meets_device_integrity';
  if (verdicts.some(verdict => KNOWN_INTEGRITY_LABELS.some(label => label === verdict))) {
    return 'other_integrity_label';
  }
  return 'no_known_label';
}

/** Obtain a GCP access token from a service-account key via JWT bearer assertion. */
async function requestAccessToken(
  clientEmail: string,
  privateKey: string,
  tokenUri: string
): Promise<{ token: string; refreshAt: number }> {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claimSet = Buffer.from(
    JSON.stringify({
      iss: clientEmail,
      scope: GOOGLE_PLAY_INTEGRITY_SCOPE,
      aud: tokenUri,
      exp: now + 3600,
      iat: now,
    })
  ).toString('base64url');

  const signingInput = `${header}.${claimSet}`;
  const sign = createSign('RSA-SHA256');
  sign.update(signingInput);
  sign.end();
  const sig = sign.sign(privateKey, 'base64url');
  const jwt = `${signingInput}.${sig}`;

  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
    signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Google token endpoint ${res.status}`);
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  if (!data.access_token) throw new Error('Google token endpoint returned no access_token');
  // Without expires_in, fall back to the standard one-hour Google lifetime.
  const lifetimeMs = (data.expires_in ?? 3600) * 1000;
  return { token: data.access_token, refreshAt: Date.now() + lifetimeMs };
}

/**
 * Return a cached access token when it is still outside the expiry margin;
 * otherwise mint a fresh one. Concurrent callers awaiting the same cold start
 * share one in-flight refresh; a failed refresh clears the entry so the next
 * caller retries.
 */
async function getAccessToken(
  clientEmail: string,
  privateKey: string,
  tokenUri: string
): Promise<string> {
  const cached = accessTokenCache.get(clientEmail);
  if (cached && cached.refreshAt > Date.now()) return cached.token;
  if (cached?.inflight) return cached.inflight;

  // Holder lets the callbacks compare against the settled promise reference
  // without reassigning it.
  const pending: { promise?: Promise<string> } = {};
  const promise = requestAccessToken(clientEmail, privateKey, tokenUri)
    .then(({ token, refreshAt }) => {
      const entry = accessTokenCache.get(clientEmail);
      if (entry?.inflight === pending.promise) {
        // Refresh inside the margin so the token stays valid for the whole
        // verify call that follows.
        accessTokenCache.set(clientEmail, {
          token,
          refreshAt: refreshAt - GOOGLE_PLAY_INTEGRITY_TOKEN_REFRESH_MARGIN_MS,
        });
      }
      return token;
    })
    .catch(err => {
      const entry = accessTokenCache.get(clientEmail);
      if (entry?.inflight === pending.promise) accessTokenCache.delete(clientEmail);
      throw err;
    });
  pending.promise = promise;

  accessTokenCache.set(clientEmail, { token: '', refreshAt: 0, inflight: promise });
  return promise;
}

/**
 * Drop the cache entry for this client email, but only while it still holds the
 * token the caller sent. A concurrent caller may already have replaced the
 * entry with a fresh token; that entry must survive.
 */
function dropRejectedAccessToken(clientEmail: string, rejectedToken: string): void {
  const entry = accessTokenCache.get(clientEmail);
  if (entry && entry.inflight === undefined && entry.token === rejectedToken) {
    accessTokenCache.delete(clientEmail);
  }
}

type PlayIntegrityConfig =
  | { auth: 'vercel-wif'; expectedPackageName: string; expectedCertDigests: Uint8Array[] }
  | {
      auth: 'service-account';
      expectedPackageName: string;
      expectedCertDigests: Uint8Array[];
      serviceAccountKey: string;
    };

function getPlayIntegrityConfig(): PlayIntegrityConfig {
  const production = isConfirmedProductionRuntime();
  // A production deployment authenticates through Vercel OIDC and reads no
  // static key; every other target keeps the environment key.
  const legacyKey = production ? '' : getEnvVariable(PLAY_INTEGRITY_ENV_NAME);
  if ((!production && !legacyKey) || !GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME) {
    captureMessage('google_play_integrity_missing_credentials');
    throw new Error('Google Play Integrity credentials not configured');
  }

  const expectedCertDigests = parseCertDigestAllowlist();
  if (expectedCertDigests.length === 0) {
    captureMessage('play_integrity_cert_digest_allowlist_missing');
    throw new Error('Google Play Integrity certificate allowlist not configured');
  }

  if (production) {
    return {
      auth: 'vercel-wif',
      expectedPackageName: GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME,
      expectedCertDigests,
    };
  }
  return {
    auth: 'service-account',
    expectedPackageName: GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME,
    expectedCertDigests,
    serviceAccountKey: legacyKey,
  };
}

/** The configured signing-certificate digests, or an empty list when unset. */
function parseCertDigestAllowlist(): Uint8Array[] {
  return (
    GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS?.split(',')
      .map(parsePlayIntegrityCertificateDigest)
      .filter((digest): digest is Uint8Array => digest !== null) ?? []
  );
}

export type PlayIntegrityResult =
  | { ok: true; packageName: string }
  | { ok: false; error: PlayIntegrityError; diagnostics: PlayIntegrityDiagnostics };

/**
 * The classification of a verdict that was never parsed, so a refusal before the
 * payload exists still reports a complete, log-safe shape.
 */
const UNPARSED_VERDICT_DIAGNOSTICS: PlayIntegrityDiagnostics = {
  appRecognition: 'missing',
  certificatePresent: false,
  deviceIntegrity: 'missing',
};

/**
 * Verify a Play Integrity verdict token.
 *
 * Binds the token to the server-issued challenge via `requestHash`, the
 * standard request field, falling back to the legacy `nonce` field for classic
 * requests; the selected value must equal the base64 SHA-256 digest of the
 * challenge. Requires MEETS_DEVICE_INTEGRITY in the deviceRecognitionVerdict
 * array. Verifies package name and signing certificate digest.
 *
 * Throws on infrastructure faults (network errors, auth failures) so the
 * admission layer can surface them as 5xx.
 */
export async function verifyPlayIntegrity(
  integrityToken: string,
  challenge: string
): Promise<PlayIntegrityResult> {
  const config = getPlayIntegrityConfig();

  // Decode and verify the integrity token
  let accessToken: string;
  let clientEmail: string | null = null;
  try {
    if (config.auth === 'vercel-wif') {
      const minted = await mintVercelWifAccessToken(PLAY_INTEGRITY_WIF);
      accessToken = minted.accessToken;
    } else {
      const saKey = parseServiceAccountKey(config.serviceAccountKey);
      clientEmail = saKey.clientEmail;
      accessToken = await getAccessToken(
        clientEmail,
        saKey.privateKeyPem,
        saKey.tokenUri || GOOGLE_PLAY_INTEGRITY_ENDPOINTS.tokenUri
      );
    }
  } catch (err) {
    captureMessage('google_play_integrity_auth_failure');
    throw new Error('Failed to obtain Play Integrity access token', { cause: err });
  }

  // Google requires the app's package name as the resource path on the decode
  // endpoint; the project number alone is rejected.
  const response = await fetch(
    `${GOOGLE_PLAY_INTEGRITY_ENDPOINTS.apiBase}/${encodeURIComponent(config.expectedPackageName)}:decodeIntegrityToken`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ integrityToken }),
      signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS),
    }
  );

  if (!response.ok) {
    // A refused credential (401/403) must not be replayed: the next admission
    // mints a fresh access token instead of resending a rejected one for the
    // rest of its lifetime. Every other status is a verdict or provider
    // condition, so its token stays cached.
    if (response.status === 401 || response.status === 403) {
      if (config.auth === 'vercel-wif') {
        invalidateVercelWifAccessToken(PLAY_INTEGRITY_WIF, accessToken);
      } else if (clientEmail) {
        dropRejectedAccessToken(clientEmail, accessToken);
      }
    }
    // An ordinary invalid token is a 400 from Google: a client refusal, not
    // an infrastructure fault. Map it to the invalid-token outcome instead
    // of reporting and throwing it as a 500.
    if (response.status === 400) {
      await response.body?.cancel().catch(() => undefined);
      countAdmissionCondition('play_integrity_invalid_token');
      return { ok: false, error: 'INVALID_TOKEN', diagnostics: UNPARSED_VERDICT_DIAGNOSTICS };
    }
    captureMessage(`play_integrity_api_status: ${response.status}`);
    throw new Error(`Play Integrity API returned ${response.status}`);
  }

  const result = await readBoundedVerdict(response);
  const decoded = PlayIntegrityDecodeResponseSchema.safeParse(result);
  const parsed = PlayIntegrityVerdictSchema.safeParse(
    decoded.success ? decoded.data.tokenPayloadExternal : undefined
  );
  if (!parsed.success) {
    countAdmissionCondition('play_integrity_invalid_token');
    return { ok: false, error: 'INVALID_TOKEN', diagnostics: UNPARSED_VERDICT_DIAGNOSTICS };
  }
  const payload = parsed.data;

  const certDigests = payload.appIntegrity?.certificateSha256Digest ?? [];
  const diagnostics: PlayIntegrityDiagnostics = {
    appRecognition: classifyAppRecognition(payload.appIntegrity?.appRecognitionVerdict),
    certificatePresent: certDigests.length > 0,
    deviceIntegrity: classifyDeviceIntegrity(payload.deviceIntegrity?.deviceRecognitionVerdict),
  };

  // ── Challenge binding ───────────────────────────────────────────────────
  // Standard requests bind through `requestHash`, returned verbatim; classic
  // requests use `nonce`. The client sends standard requests, so read
  // `requestHash` and fall back to `nonce` only so a device still running a
  // classic-request build is not refused mid-rollout. Both are compared
  // against the same digest, so accepting either binds the same challenge.
  const binding = payload.requestDetails?.requestHash ?? payload.requestDetails?.nonce;
  if (!binding) {
    countAdmissionCondition('play_integrity_missing_request_hash');
    return { ok: false, error: 'NONCE_MISMATCH', diagnostics };
  }

  const expectedBinding = createHash('sha256').update(challenge, 'utf8').digest('base64');
  if (binding !== expectedBinding) {
    countAdmissionCondition('play_integrity_request_hash_mismatch');
    return { ok: false, error: 'NONCE_MISMATCH', diagnostics };
  }

  // ── Package identity ────────────────────────────────────────────────────
  const actualPackageName =
    payload.requestDetails?.requestPackageName ?? payload.appIntegrity?.packageName;
  if (!actualPackageName || actualPackageName !== config.expectedPackageName) {
    countAdmissionCondition('play_integrity_package_mismatch');
    return { ok: false, error: 'PACKAGE_MISMATCH', diagnostics };
  }

  // ── Verdict freshness ───────────────────────────────────────────────────
  const timestampMillis = payload.requestDetails?.timestampMillis;
  if (timestampMillis !== undefined && !isPlayIntegrityVerdictFresh(timestampMillis, Date.now())) {
    countAdmissionCondition('play_integrity_verdict_stale');
    return { ok: false, error: 'STALE', diagnostics };
  }

  // ── App recognition ─────────────────────────────────────────────────────
  const appVerdict = payload.appIntegrity?.appRecognitionVerdict;
  if (appVerdict !== PLAY_RECOGNIZED) {
    countAdmissionCondition('play_integrity_app_unrecognized');
    return { ok: false, error: 'APP_NOT_RECOGNIZED', diagnostics };
  }

  // ── Signing certificate digest ──────────────────────────────────────────
  if (!hasAcceptedPlayIntegrityCertificate(config.expectedCertDigests, certDigests)) {
    countAdmissionCondition('play_integrity_cert_digest_mismatch');
    return { ok: false, error: 'CERT_DIGEST_MISMATCH', diagnostics };
  }

  // ── Device integrity: must contain MEETS_DEVICE_INTEGRITY in the array ──
  const deviceVerdicts = payload.deviceIntegrity?.deviceRecognitionVerdict;
  if (!deviceVerdicts || !Array.isArray(deviceVerdicts) || deviceVerdicts.length === 0) {
    // Same refusal reason as an array without the required label: the verdict
    // did not establish device integrity, so both count on one metric.
    countAdmissionCondition('play_integrity_device_verdict_insufficient');
    return { ok: false, error: 'DEVICE_NOT_RECOGNIZED', diagnostics };
  }

  if (!deviceVerdicts.includes(REQUIRED_INTEGRITY_LABEL)) {
    countAdmissionCondition('play_integrity_device_verdict_insufficient');
    return { ok: false, error: 'DEVICE_NOT_RECOGNIZED', diagnostics };
  }

  return { ok: true, packageName: actualPackageName };
}
