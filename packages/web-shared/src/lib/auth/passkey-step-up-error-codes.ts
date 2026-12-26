/**
 * Stable refusal codes for passkey ceremonies and session step-up verification.
 *
 * This module is deliberately free of `server-only`: server verification, API
 * routes, and browser handlers all import this one map, so emitted wire codes
 * and client failure classification cannot drift apart.
 */
import { PASSKEY_MANAGEMENT_ERROR_CODES } from '@kilocode/app-shared/auth';

export const PASSKEY_STEP_UP_ERROR_CODES = {
  challengeExpired: 'CHALLENGE_EXPIRED',
  challengeAlreadyUsed: 'CHALLENGE_ALREADY_USED',
  wrongChallenge: 'WRONG_CHALLENGE',
  unknownCredential: 'UNKNOWN_CREDENTIAL',
  verificationFailed: 'VERIFICATION_FAILED',
  passkeyManagementAuthorizationInvalid: PASSKEY_MANAGEMENT_ERROR_CODES.authorizationInvalid,
  passkeyManagementRequired: PASSKEY_MANAGEMENT_ERROR_CODES.required,
  passkeyManagementDeviceUnsupported: PASSKEY_MANAGEMENT_ERROR_CODES.deviceUnsupported,
  sessionUnbound: 'SESSION_UNBOUND',
  notEnrolled: 'NOT_ENROLLED',
  sessionChanged: 'SESSION_CHANGED',
  invalidBinding: 'INVALID_BINDING',
} as const;

/** Refusal codes a passkey ceremony route can answer. */
export type PasskeyErrorCode =
  | typeof PASSKEY_STEP_UP_ERROR_CODES.challengeExpired
  | typeof PASSKEY_STEP_UP_ERROR_CODES.challengeAlreadyUsed
  | typeof PASSKEY_STEP_UP_ERROR_CODES.wrongChallenge
  | typeof PASSKEY_STEP_UP_ERROR_CODES.unknownCredential
  | typeof PASSKEY_STEP_UP_ERROR_CODES.verificationFailed
  | typeof PASSKEY_STEP_UP_ERROR_CODES.passkeyManagementAuthorizationInvalid;

/** Refusal codes a session step-up ceremony route can answer. */
export type StepUpVerificationErrorCode =
  | typeof PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound
  | typeof PASSKEY_STEP_UP_ERROR_CODES.notEnrolled
  | typeof PASSKEY_STEP_UP_ERROR_CODES.challengeExpired
  | typeof PASSKEY_STEP_UP_ERROR_CODES.challengeAlreadyUsed
  | typeof PASSKEY_STEP_UP_ERROR_CODES.wrongChallenge
  | typeof PASSKEY_STEP_UP_ERROR_CODES.unknownCredential
  | typeof PASSKEY_STEP_UP_ERROR_CODES.sessionChanged
  | typeof PASSKEY_STEP_UP_ERROR_CODES.invalidBinding
  | typeof PASSKEY_STEP_UP_ERROR_CODES.verificationFailed;
