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
