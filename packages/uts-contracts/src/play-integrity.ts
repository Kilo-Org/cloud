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

/** How old a Play Integrity verdict may be, and how far ahead of this clock. */
export const PLAY_INTEGRITY_VERDICT_MAX_AGE_MS = 5 * 60 * 1000;
export const PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS = 60 * 1000;

/** Every refusal the Play Integrity verifiers can name. */
export const PLAY_INTEGRITY_REFUSALS = [
  'token_invalid',
  'request_hash_mismatch',
  'package_mismatch',
  'stale',
  'app_not_recognized',
  'certificate_mismatch',
  'device_integrity',
] as const;

export type PlayIntegrityRefusal = (typeof PLAY_INTEGRITY_REFUSALS)[number];
/** A refusal decided by checking a decoded verdict (every refusal but `token_invalid`). */
export type PlayIntegrityVerdictRefusal = Exclude<PlayIntegrityRefusal, 'token_invalid'>;

const TimestampMillisSchema = z
  .string()
  .regex(/^[0-9]{1,16}$/)
  .transform(Number);

const PlayIntegrityRequestDetailsSchema = z.looseObject({
  requestPackageName: z.string().optional(),
  requestHash: z.string().optional(),
  /** Classic requests carry the challenge digest in `nonce` instead of `requestHash`. */
  nonce: z.string().optional(),
  timestampMillis: TimestampMillisSchema.optional(),
});

const PlayIntegrityAppIntegritySchema = z.looseObject({
  appRecognitionVerdict: z.string().optional(),
  packageName: z.string().optional(),
  certificateSha256Digest: z.array(z.string()).optional(),
});

const PlayIntegrityDeviceIntegritySchema = z.looseObject({
  deviceRecognitionVerdict: z.array(z.string()).optional(),
});

/** Google's `decodeIntegrityToken` answer wrapper. */
export const PlayIntegrityDecodeResponseSchema = z.looseObject({
  tokenPayloadExternal: z.unknown(),
});

/** A decoded verdict as web reads it: partial forms (such as UNEVALUATED) stay parseable. */
export const PlayIntegrityVerdictSchema = z.looseObject({
  requestDetails: PlayIntegrityRequestDetailsSchema.optional(),
  appIntegrity: PlayIntegrityAppIntegritySchema.optional(),
  deviceIntegrity: PlayIntegrityDeviceIntegritySchema.optional(),
});
export type PlayIntegrityVerdict = z.output<typeof PlayIntegrityVerdictSchema>;

/** The parts of a decoded verdict UTS checks; a verdict without them does not pass. */
export const PlayIntegrityStrictVerdictSchema = PlayIntegrityVerdictSchema.extend({
  requestDetails: PlayIntegrityRequestDetailsSchema.extend({
    requestPackageName: z.string(),
    timestampMillis: TimestampMillisSchema,
  }),
  appIntegrity: PlayIntegrityAppIntegritySchema.extend({
    appRecognitionVerdict: z.string(),
  }),
  deviceIntegrity: PlayIntegrityDeviceIntegritySchema,
});
export type PlayIntegrityStrictVerdict = z.output<typeof PlayIntegrityStrictVerdictSchema>;

/**
 * A SHA-256 digest as configured or as Google sends it: 64 hex digits (with or without colons, as
 * the Play Console shows them) or base64 (Google's base64url, with or without padding). Null for
 * anything that is not 32 bytes. Base64 comparison stays case-sensitive: case changes the bytes.
 */
export function parsePlayIntegrityCertificateDigest(value: string): Uint8Array | null {
  const trimmed = value.trim();
  const hex = trimmed.replaceAll(':', '');
  if (/^[0-9a-fA-F]{64}$/.test(hex)) {
    const bytes = new Uint8Array(32);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }
  if (!/^[A-Za-z0-9_+/-]{43}=?$/.test(trimmed)) return null;
  const base64 = trimmed.replaceAll('-', '+').replaceAll('_', '/').replace(/=$/, '');
  try {
    const binary = atob(`${base64}=`);
    if (binary.length !== 32) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Lower-case hex of a digest, for byte-exact comparisons. */
export function playIntegrityDigestToHex(digest: Uint8Array): string {
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** Whether any presented certificate digest names one of the accepted SHA-256 digests. */
export function hasAcceptedPlayIntegrityCertificate(
  accepted: readonly Uint8Array[],
  presented: readonly string[] | undefined
): boolean;
export function hasAcceptedPlayIntegrityCertificate(
  presented: readonly string[] | undefined,
  accepted: readonly Uint8Array[]
): boolean;
export function hasAcceptedPlayIntegrityCertificate(
  first: readonly Uint8Array[] | readonly string[] | undefined,
  second: readonly Uint8Array[] | readonly string[] | undefined
): boolean {
  const firstIsPresented =
    first === undefined || (first.length > 0 && typeof first[0] === 'string');
  const presented = (firstIsPresented ? first : second) as readonly string[] | undefined;
  const accepted = (firstIsPresented ? second : first) as readonly Uint8Array[] | undefined;
  if (!presented?.length || !accepted?.length) return false;
  const acceptedHex = new Set(accepted.map(playIntegrityDigestToHex));
  return presented.some(value => {
    const digest = parsePlayIntegrityCertificateDigest(value);
    return digest !== null && acceptedHex.has(playIntegrityDigestToHex(digest));
  });
}

/** Whether a verdict timestamp lies within the allowed age and clock skew. */
export function isPlayIntegrityVerdictFresh(timestampMillis: number, nowMs: number): boolean {
  const age = nowMs - timestampMillis;
  return age <= PLAY_INTEGRITY_VERDICT_MAX_AGE_MS && age >= -PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS;
}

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
