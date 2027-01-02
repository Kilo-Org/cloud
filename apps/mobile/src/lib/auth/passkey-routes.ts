/**
 * Canonical passkey API route paths, shared by the passkey client, the
 * management flows, and the auth routing registries.
 *
 * This module has no imports so any auth module can reference it without
 * introducing a circular dependency.
 */
/** The web page a person approves a passkey management SSO handoff on. */
export const PASSKEY_APPROVAL_PATH = '/passkey-approval';

export const PASSKEY_ROUTES = {
  authenticate: '/api/auth/passkey/authenticate',
  register: '/api/auth/passkey/register',
  managementAuthorize: '/api/auth/passkey/management/authorize',
  managementEmailCode: '/api/auth/passkey/management/email-code',
  managementSsoStart: '/api/auth/passkey/management/sso/start',
  managementSsoCollect: '/api/auth/passkey/management/sso/collect',
} as const;
