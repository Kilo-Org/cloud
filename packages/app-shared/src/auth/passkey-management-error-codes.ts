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
  invalidCode: 'INVALID_CODE',
  invalidTicket: 'INVALID_TICKET',
  tooManyAttempts: 'TOO_MANY_ATTEMPTS',
  codeInProgress: 'CODE_IN_PROGRESS',
  ssoNotRequired: 'SSO_NOT_REQUIRED',
  ssoApprovalInvalid: 'SSO_APPROVAL_INVALID',
  ssoApprovalPending: 'SSO_APPROVAL_PENDING',
  ssoError: 'SSO_ERROR',
  emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
  rateLimited: 'RATE_LIMITED',
  payloadTooLarge: 'PAYLOAD_TOO_LARGE',
  invalidRequest: 'INVALID_REQUEST',
} as const;

export type PasskeyManagementErrorCode =
  (typeof PASSKEY_MANAGEMENT_ERROR_CODES)[keyof typeof PASSKEY_MANAGEMENT_ERROR_CODES];
