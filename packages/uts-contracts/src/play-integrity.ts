import { z } from 'zod';

/**
 * Google Play Integrity protocol constants shared by the UTS Worker verifier and the web app
 * verifier. Both exchange a service-account assertion for an access token and decode the app's
 * integrity token through the same Google endpoints.
 */

/** Where the decode and the service account's token exchange go. */
export type PlayIntegrityEndpoints = { tokenUri: string; apiBase: string };

const GOOGLE_IDENTITY_ORIGIN = 'https://oauth2.googleapis.com';
const PLAY_INTEGRITY_ORIGIN = 'https://playintegrity.googleapis.com';

/** Google's endpoints, the only ones a deployed environment uses. */
export const GOOGLE_PLAY_INTEGRITY_ENDPOINTS: PlayIntegrityEndpoints = {
  tokenUri: new URL('/token', GOOGLE_IDENTITY_ORIGIN).href,
  apiBase: new URL('/v1', PLAY_INTEGRITY_ORIGIN).href,
};

/** The OAuth scope a Google access token for Play Integrity is minted for. */
export const GOOGLE_PLAY_INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity';

/** A cached access token is replaced this long before it expires. */
export const GOOGLE_PLAY_INTEGRITY_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Google's default daily Play Integrity decode quota for a project. */
export const GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA = 10_000;

/**
 * Each surface's daily Play Integrity decode allocation. Their sum must never exceed
 * `GOOGLE_PLAY_INTEGRITY_DAILY_QUOTA`, so no surface can drain the quota the others need.
 */
export const PLAY_INTEGRITY_DAILY_DECODE_BUDGETS = {
  utsExchange: 4000,
  utsEmailStart: 4000,
  webAdmission: 2000,
} as const;

/** Google's verdict labels the verifiers distinguish by name. */
export const GOOGLE_PLAY_INTEGRITY_VERDICT_LABELS = {
  playRecognized: 'PLAY_RECOGNIZED',
  unrecognizedVersion: 'UNRECOGNIZED_VERSION',
  unevaluated: 'UNEVALUATED',
  meetsDeviceIntegrity: 'MEETS_DEVICE_INTEGRITY',
  meetsBasicIntegrity: 'MEETS_BASIC_INTEGRITY',
  meetsStrongIntegrity: 'MEETS_STRONG_INTEGRITY',
  meetsVirtualIntegrity: 'MEETS_VIRTUAL_INTEGRITY',
} as const;

const PKCS8_LABEL = ['PRIVATE', 'KEY'].join(' ');
const PEM_ARMOR_BAR = '-'.repeat(5);
const PKCS8_PREFIX = `${PEM_ARMOR_BAR}BEGIN ${PKCS8_LABEL}${PEM_ARMOR_BAR}`;

/** The fields of a Google service-account key file (JSON) both verifiers use. */
export type ServiceAccountKey = {
  clientEmail: string;
  privateKeyId: string;
  privateKeyPem: string;
  tokenUri?: string;
};

export const ServiceAccountKeySchema = z
  .looseObject({
    type: z.literal('service_account'),
    client_email: z.email(),
    private_key_id: z.string().regex(/^[0-9a-f]{40}$/),
    private_key: z.string().startsWith(PKCS8_PREFIX),
    token_uri: z.string().nullish(),
  })
  .transform((key): ServiceAccountKey => ({
    clientEmail: key.client_email,
    privateKeyId: key.private_key_id,
    privateKeyPem: key.private_key,
    ...(key.token_uri ? { tokenUri: key.token_uri } : {}),
  }));

/** Each way a Play Integrity verdict can be refused, shared by every verifier. */
export const PLAY_INTEGRITY_REFUSAL_REASONS = [
  'request_hash_mismatch',
  'package_mismatch',
  'stale',
  'app_not_recognized',
  'certificate_mismatch',
  'device_integrity',
] as const;
export type PlayRefusal = (typeof PLAY_INTEGRITY_REFUSAL_REASONS)[number];

/** Canonical verification failures before an admission layer maps them to its own codes. */
export const PLAY_INTEGRITY_VERIFICATION_ERRORS = [
  'INVALID_TOKEN',
  'STALE',
  'DEVICE_NOT_RECOGNIZED',
  'APP_NOT_RECOGNIZED',
  'NONCE_MISMATCH',
  'PACKAGE_MISMATCH',
  'CERT_DIGEST_MISMATCH',
] as const;
export type PlayIntegrityVerificationError = (typeof PLAY_INTEGRITY_VERIFICATION_ERRORS)[number];

/** How old a verdict may be, and how far ahead of this clock. */
export const PLAY_INTEGRITY_VERDICT_MAX_AGE_MS = 5 * 60 * 1000;
export const PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS = 60 * 1000;

/** The loose envelope Google's `decodeIntegrityToken` answer arrives in. */
export const PlayIntegrityDecodeResponseSchema = z.looseObject({
  tokenPayloadExternal: z.unknown(),
});

/** The raw payload as Google's JSON carries it (`timestampMillis` a decimal string). */
export const PlayIntegrityRawTokenPayloadSchema = z.looseObject({
  requestDetails: z.looseObject({
    requestPackageName: z.string(),
    requestHash: z.string().optional(),
    nonce: z.string().optional(),
    timestampMillis: z.string().regex(/^[0-9]{1,16}$/),
  }),
  appIntegrity: z.looseObject({
    appRecognitionVerdict: z.string(),
    packageName: z.string().optional(),
    certificateSha256Digest: z.array(z.string()).optional(),
  }),
  deviceIntegrity: z
    .looseObject({
      deviceRecognitionVerdict: z.array(z.string()).optional(),
    })
    .optional(),
  accountDetails: z
    .looseObject({
      appLicensingVerdict: z.string().optional(),
    })
    .optional(),
});
export type PlayIntegrityRawTokenPayload = z.output<typeof PlayIntegrityRawTokenPayloadSchema>;

/** The decoded payload with `timestampMillis` parsed for freshness checks. */
export const PlayIntegrityTokenPayloadSchema = PlayIntegrityRawTokenPayloadSchema.transform(
  raw => ({
    ...raw,
    requestDetails: {
      ...raw.requestDetails,
      timestampMillis: Number(raw.requestDetails.timestampMillis),
    },
  })
);
export type PlayVerdict = z.output<typeof PlayIntegrityTokenPayloadSchema>;

/** True when the verdict timestamp is within the allowed age and clock skew. */
export function isPlayIntegrityVerdictFresh(timestampMillis: number, nowMs: number): boolean {
  const age = nowMs - timestampMillis;
  return (
    Number.isFinite(age) &&
    age <= PLAY_INTEGRITY_VERDICT_MAX_AGE_MS &&
    age >= -PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS
  );
}

const PLAY_INTEGRITY_HEX = /^[0-9a-fA-F]{64}$/;
const PLAY_INTEGRITY_BASE64 = /^[A-Za-z0-9_+/-]{43}=?$/;

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * A SHA-256 digest as configured or as Google sends it: 64 hex digits (with or without colons, as
 * the Play Console shows them) or base64/base64url (with or without padding). Null for anything
 * that is not 32 bytes. Uses only runtime-portable globals.
 */
export function parsePlayIntegrityCertificateDigest(value: string): Uint8Array | null {
  const trimmed = value.trim();
  const hex = trimmed.replaceAll(':', '');
  if (PLAY_INTEGRITY_HEX.test(hex)) {
    const bytes = new Uint8Array(32);
    for (let index = 0; index < 32; index += 1) {
      bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
  }
  if (!PLAY_INTEGRITY_BASE64.test(trimmed)) return null;
  const normalized = trimmed.replaceAll('-', '+').replaceAll('_', '/').replace(/=+$/, '');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    if (binary.length !== 32) return null;
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function canonicalDigestHex(value: string | Uint8Array): string | null {
  if (typeof value === 'string') {
    const parsed = parsePlayIntegrityCertificateDigest(value);
    return parsed === null ? null : bytesToHex(parsed);
  }
  return value.length === 32 ? bytesToHex(value) : null;
}

/** Whether any present certificate digest canonically equals any accepted 32-byte digest. */
export function certificateDigestsMatch(
  present: readonly (string | Uint8Array)[],
  accepted: readonly (string | Uint8Array)[]
): boolean {
  const acceptedHex = new Set<string>();
  for (const value of accepted) {
    const hex = canonicalDigestHex(value);
    if (hex !== null) acceptedHex.add(hex);
  }
  if (acceptedHex.size === 0) return false;
  for (const value of present) {
    const hex = canonicalDigestHex(value);
    if (hex !== null && acceptedHex.has(hex)) return true;
  }
  return false;
}
