/**
 * Canonical passkey-management refusal wire codes.
 *
 * Kept runtime-neutral so server emitters in web and route/classifier code in
 * web and mobile all reference the same values and cannot drift apart.
 */
export const PASSKEY_MANAGEMENT_ERROR_CODES = {
  required: 'PASSKEY_MANAGEMENT_REQUIRED',
  authorizationInvalid: 'PASSKEY_MANAGEMENT_AUTHORIZATION_INVALID',
  deviceUnsupported: 'PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED',
} as const;

export type PasskeyManagementErrorCode =
  (typeof PASSKEY_MANAGEMENT_ERROR_CODES)[keyof typeof PASSKEY_MANAGEMENT_ERROR_CODES];
