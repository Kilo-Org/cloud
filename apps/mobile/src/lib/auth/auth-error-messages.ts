import { type AuthErrorType } from '@kilocode/app-shared/auth';
import { i18n } from '@/i18n';
import type en from '@/i18n/locales/en.json';

import { type MobileUtsErrorCode } from './uts-error';

/** `Object.hasOwn` under a short name so the map lookup stays one line. */
const hasOwn = Object.hasOwn;

/**
 * Every catalog key a translated-at-render auth error may carry. Derived from
 * the English catalog's `authErrors` section, so a typo or a key the catalog
 * dropped is a compile error instead of a raw key rendered to the user.
 */
type AuthErrorsSection = (typeof en)['authErrors'];
export type AuthErrorMessageKey = `authErrors.${keyof AuthErrorsSection & string}`;

/**
 * Client-side code for an unknown-key refusal whose fresh proof could not be
 * built. Retrying rebuilds the attestation, so it reads as the retryable
 * admission message rather than the browser-only one a server
 * `ADMISSION_REQUIRED` shows — and carrying a code keeps `passkey-client.ts`
 * from reporting the failed proof as a cancelled ceremony.
 */
export const ADMISSION_RECOVERY_FAILED = 'ADMISSION_RECOVERY_FAILED';

/**
 * Shared server error code to catalog key. Exhaustive over `AuthErrorType`, so
 * a shared code added to the canonical tuple must choose its copy here.
 */
export const SHARED_AUTH_ERROR_KEYS = {
  'EMAIL-ALREADY-USED': 'authErrors.differentOauth',
  'DIFFERENT-OAUTH': 'authErrors.differentOauth',
  'ACCOUNT-ALREADY-LINKED': 'authErrors.default',
  'PROVIDER-ALREADY-LINKED': 'authErrors.default',
  'LINKING-FAILED': 'authErrors.default',
  'USER-NOT-FOUND': 'authErrors.default',
  'UNKNOWN-ERROR': 'authErrors.default',
  TURNSTILE_REQUIRED: 'authErrors.default',
  SYSTEM_ERROR: 'authErrors.default',
  INVALID_VERIFICATION: 'authErrors.default',
  IP_MISMATCH: 'authErrors.default',
  SSO_ERROR: 'authErrors.ssoError',
  // Only surfaced by Apple/Google paths; the email-OTP request returns opaque 200 for blocked domains
  BLOCKED: 'authErrors.blocked',
  'SIGNUP-RATE-LIMITED': 'authErrors.signupRateLimited',
  // Without the methods or a matching button, the browser sign-in offers Google and Apple.
  'SIGNUP-STEP-UP': 'authErrors.signupStepUp',
  'SIGNUP-UNAVAILABLE': 'authErrors.default',
  'EMAIL-SIGNUP-DISABLED': 'authErrors.default',
  'EMAIL-REQUIRED': 'authErrors.default',
  // Admission: server refuses the device under enforce mode — non-retryable.
  ADMISSION_REQUIRED: 'authErrors.admissionRequired',
  // The page error for a refused account-linking change, not a sign-in SSO prompt:
  // it has no "More sign-in options" CTA to point at, so it keeps generic copy.
  'SIGN-IN-METHOD-SSO-REQUIRED': 'authErrors.default',
} satisfies Record<AuthErrorType, AuthErrorMessageKey>;

/** Mobile-only server and client error codes, keeping their existing copy. */
const MOBILE_AUTH_ERROR_KEYS = {
  INVALID_CODE: 'authErrors.invalidCode',
  CODE_IN_PROGRESS: 'authErrors.codeInProgress',
  TOO_MANY_ATTEMPTS: 'authErrors.tooManyAttempts',
  // The native token route's firewall rate limit, on the address or the account.
  RATE_LIMITED: 'authErrors.tooManySignInAttempts',
  INVALID_TOKEN: 'authErrors.invalidToken',
  INVALID_EMAIL: 'authErrors.invalidEmail',
  INVALID_REQUEST: 'authErrors.invalidRequest',
  EMAIL_DELIVERY_FAILED: 'authErrors.emailDeliveryFailed',
  // Client-side: the bounded auth POST aborted before the server answered.
  TIMEOUT: 'authErrors.signInTimedOut',
  // Client-side: the unknown-key refusal's fresh proof could not be built.
  ADMISSION_RECOVERY_FAILED: 'authErrors.retryableAdmission',
} satisfies Record<string, AuthErrorMessageKey>;

/**
 * Server error code to catalog key. The map holds keys, never English: a code
 * that reaches the user must read in the user's language, and the copy lives
 * in one place with every other string.
 */
const AUTH_ERROR_KEYS = {
  ...SHARED_AUTH_ERROR_KEYS,
  ...MOBILE_AUTH_ERROR_KEYS,
} satisfies Record<string, AuthErrorMessageKey>;

/** The message shown when no code matched, in the active language. */
export function defaultErrorMessage(): string {
  return i18n.t('authErrors.default');
}

/** The retryable device-admission message, in the active language. */
export function retryableAdmissionError(): string {
  return i18n.t('authErrors.retryableAdmission');
}

/**
 * Server error code to catalog key, untranslated. Render-time translation (an
 * inline field error or a banner that survives a language switch) must call
 * `t` on this key when it renders, not store `mapError`'s output — an already
 * translated string freezes the language it was mapped in.
 */
export function mapErrorKey(errorCode: string | undefined): AuthErrorMessageKey {
  if (!errorCode) {
    return 'authErrors.default';
  }
  return hasOwn(AUTH_ERROR_KEYS, errorCode)
    ? AUTH_ERROR_KEYS[errorCode as keyof typeof AUTH_ERROR_KEYS]
    : 'authErrors.default';
}

export function mapError(errorCode: string | undefined): string {
  return i18n.t(mapErrorKey(errorCode));
}

/**
 * The native sign-in endpoints' refusal codes to catalog keys. They are lowercase OAuth-style
 * codes, unlike the page routes' uppercase ones; the code step reads them so a wrong code, an
 * exhausted code (`code_locked`, a new code arrives), a rate limit and a blocked account name
 * their next step instead of the generic refusal. `codes_stopped` (codes stopped for the whole
 * address, so no new code arrives) keeps the too-many-attempts copy and the options control in
 * `use-native-auth`; it names no pending account.
 */
const NATIVE_REFUSAL_KEYS = {
  invalid_code: 'authErrors.invalidCode',
  code_locked: 'authErrors.tooManyAttempts',
  rate_limited: 'authErrors.tooManySignInAttempts',
  account_blocked: 'authErrors.blocked',
  email_unverified: 'authErrors.emailUnverified',
  method_in_use: 'authErrors.differentOauth',
  grant_limit: 'authErrors.grantLimit',
  attestation_unavailable: 'authErrors.admissionRequired',
  device_attestation_refused: 'authErrors.admissionRequired',
} satisfies Partial<Record<MobileUtsErrorCode, AuthErrorMessageKey>>;

/** The catalog key for a native sign-in refusal code, or undefined when no copy names it. */
export function nativeRefusalKey(errorCode: MobileUtsErrorCode): AuthErrorMessageKey | undefined {
  return hasOwn(NATIVE_REFUSAL_KEYS, errorCode)
    ? NATIVE_REFUSAL_KEYS[errorCode as keyof typeof NATIVE_REFUSAL_KEYS]
    : undefined;
}

/** Where the refusal reads: the sign-in screen, or the code step below it. */
export type SignupStepUpSurface = 'sign-in' | 'code';

/**
 * The `SIGNUP-STEP-UP` message. It names an allowed Apple or Google button only when that button
 * is on this sign-in screen; otherwise it points to the browser sign-in options. On the code step
 * neither button nor the options control is on screen — only Back is — so it points back there.
 */
export function signupStepUpMessage(
  methods: readonly string[] | undefined,
  shown: { apple: boolean; google: boolean },
  surface: SignupStepUpSurface = 'sign-in'
): string {
  if (surface === 'code') {
    return i18n.t('authErrors.signupStepUpBack');
  }
  if (shown.apple && methods?.includes('apple')) {
    return i18n.t('authErrors.signupStepUpApple');
  }
  if (shown.google && methods?.includes('google')) {
    return i18n.t('authErrors.signupStepUpGoogle');
  }
  return i18n.t('authErrors.signupStepUp');
}
