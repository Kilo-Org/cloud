/** Client-safe transport refusal codes shared by server helpers and client refusal tables. */
export const AUTH_REFUSAL_CODES = {
  rateLimited: 'RATE_LIMITED',
  rateLimitUnavailable: 'RATE_LIMIT_UNAVAILABLE',
  legacyCredentialIssuanceRetired: 'LEGACY_CREDENTIAL_ISSUANCE_RETIRED',
} as const;

export type AuthRefusalCode = (typeof AUTH_REFUSAL_CODES)[keyof typeof AUTH_REFUSAL_CODES];
