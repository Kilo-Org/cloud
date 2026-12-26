/**
 * Canonical, client-safe definitions for one-time email codes stored in
 * `magic_link_tokens`. Kept free of server-only or runtime dependencies so UI
 * copy and server code share the same purpose labels and policy defaults.
 */
export const MAGIC_LINK_TOKEN_PURPOSE = {
  magicLink: 'magic_link',
  signInCode: 'sign_in_code',
  dataExportDownload: 'data_export_download',
  signInMethodChange: 'sign_in_method_change',
  passkeyEnrollment: 'passkey_enrollment',
  accountDeletion: 'account_deletion',
  accountLink: 'account_link',
  passkeyManagement: 'passkey_management',
} as const;

/** Every stored `magic_link_tokens.purpose` value, in schema order. */
export const MAGIC_LINK_TOKEN_PURPOSES = [
  MAGIC_LINK_TOKEN_PURPOSE.magicLink,
  MAGIC_LINK_TOKEN_PURPOSE.signInCode,
  MAGIC_LINK_TOKEN_PURPOSE.dataExportDownload,
  MAGIC_LINK_TOKEN_PURPOSE.signInMethodChange,
  MAGIC_LINK_TOKEN_PURPOSE.passkeyEnrollment,
  MAGIC_LINK_TOKEN_PURPOSE.accountDeletion,
  MAGIC_LINK_TOKEN_PURPOSE.accountLink,
  MAGIC_LINK_TOKEN_PURPOSE.passkeyManagement,
] as const;

export type MagicLinkTokenPurpose = (typeof MAGIC_LINK_TOKEN_PURPOSES)[number];

/** Purposes that may be issued through the sign-in code helper. */
export const EMAIL_CODE_PURPOSES = [
  MAGIC_LINK_TOKEN_PURPOSE.signInCode,
  MAGIC_LINK_TOKEN_PURPOSE.accountDeletion,
  MAGIC_LINK_TOKEN_PURPOSE.accountLink,
  MAGIC_LINK_TOKEN_PURPOSE.passkeyManagement,
] as const;

export type EmailCodePurpose = (typeof EMAIL_CODE_PURPOSES)[number];

/**
 * Purposes stored under the account's normalized email address and removed
 * with that account. Kept beside the purpose labels so code stores and
 * account-deletion cleanup cannot drift apart.
 */
export const NORMALIZED_EMAIL_CODE_PURPOSES = [
  MAGIC_LINK_TOKEN_PURPOSE.signInMethodChange,
  MAGIC_LINK_TOKEN_PURPOSE.dataExportDownload,
] as const;

/**
 * Default lifetime of a magic-link sign-in token. Shared by token issuance,
 * email copy, and confirmation UI so advertised expiry matches issued links.
 */
export const MAGIC_LINK_EXPIRY_MINUTES = 30;

/** Shared defaults for one-time email codes. */
export const EMAIL_CODE_EXPIRY_MINUTES = 10;
export const EMAIL_CODE_MAX_FAILED_ATTEMPTS = 5;
export const EMAIL_CODE_LOCKOUT_MINUTES = 15;
export const EMAIL_CODE_RESEND_COOLDOWN_SECONDS = 60;
export const EMAIL_CODE_MAX_SENDS_PER_HOUR = 5;
export const EMAIL_CODE_RESERVATION_MINUTES = 2;

export const EMAIL_CODE_POLICY_DEFAULTS = {
  expiryMinutes: EMAIL_CODE_EXPIRY_MINUTES,
  maxFailedAttempts: EMAIL_CODE_MAX_FAILED_ATTEMPTS,
  lockoutMinutes: EMAIL_CODE_LOCKOUT_MINUTES,
  resendCooldownSeconds: EMAIL_CODE_RESEND_COOLDOWN_SECONDS,
  maxSendsPerHour: EMAIL_CODE_MAX_SENDS_PER_HOUR,
  reservationMinutes: EMAIL_CODE_RESERVATION_MINUTES,
} as const;
