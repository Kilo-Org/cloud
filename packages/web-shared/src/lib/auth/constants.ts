import { SIGN_IN_METHOD_SSO_REQUIRED_ERROR } from '@kilocode/app-shared/auth';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  UTS_OAUTH_PROVIDER_DISPLAY_NAMES,
  UTS_OAUTH_PROVIDERS,
  UTS_SIGNUP_STEP_UP_PROVIDERS,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';

/** Only Claude uses different provider IDs in Web and UTS. */
export function webProviderIdForUtsProvider<T extends UtsOAuthProvider | 'workos' | 'email'>(
  provider: T
): Exclude<T, 'anthropic'> | 'claude';
export function webProviderIdForUtsProvider(provider: string) {
  return provider === 'anthropic' ? 'claude' : provider;
}

export function utsProviderIdForWebProvider<T extends AuthProviderId>(
  provider: T
): Exclude<T, 'claude'> | 'anthropic';
export function utsProviderIdForWebProvider(provider: string) {
  return provider === 'claude' ? 'anthropic' : provider;
}

export type WebOAuthProvider = Exclude<UtsOAuthProvider, 'anthropic'> | 'claude';
export type WebOAuthAndWorkosProvider = WebOAuthProvider | 'workos';

/** Web's accepted OAuth provider IDs, derived from the canonical UTS contract. */
export const WEB_OAUTH_PROVIDERS = UTS_OAUTH_PROVIDERS.map(provider =>
  webProviderIdForUtsProvider(provider)
) as [WebOAuthProvider, ...WebOAuthProvider[]];

/** Web's OAuth provider IDs plus WorkOS enterprise SSO. */
export const WEB_OAUTH_AND_WORKOS_PROVIDERS = [...WEB_OAUTH_PROVIDERS, 'workos'] as [
  WebOAuthAndWorkosProvider,
  ...WebOAuthAndWorkosProvider[],
];

/** Whether a lowercased address domain is the Gmail domain SSO policy always exempts. */
export function isGmailDomain(domain: string | null | undefined): boolean {
  return domain === 'gmail.com';
}

export const AUTH_PROVIDER_DISPLAY_NAMES: Record<AuthProviderId, string> = {
  anaconda: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.anaconda,
  email: 'Email',
  apple: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.apple,
  google: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.google,
  github: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.github,
  gitlab: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.gitlab,
  linkedin: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.linkedin,
  discord: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.discord,
  openai: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.openai,
  claude: UTS_OAUTH_PROVIDER_DISPLAY_NAMES.anthropic,
  'fake-login': 'Test Account',
  workos: 'Enterprise SSO',
  passkey: 'Passkey',
};

export type AuthErrorType =
  | 'BLOCKED'
  | 'DIFFERENT-OAUTH'
  | 'ACCOUNT-ALREADY-LINKED'
  | 'PROVIDER-ALREADY-LINKED'
  | 'LINKING-FAILED'
  | 'USER-NOT-FOUND'
  | 'UNKNOWN-ERROR'
  | 'TURNSTILE_REQUIRED'
  | 'SYSTEM_ERROR'
  | 'INVALID_VERIFICATION'
  | 'IP_MISMATCH'
  | 'SIGNUP-RATE-LIMITED'
  | 'SIGNUP-STEP-UP'
  | 'SIGNUP-UNAVAILABLE'
  | 'EMAIL-ALREADY-USED'
  | 'EMAIL-SIGNUP-DISABLED'
  | 'ADMISSION_REQUIRED'
  | 'SSO_ERROR'
  | 'EMAIL-REQUIRED'
  | typeof SIGN_IN_METHOD_SSO_REQUIRED_ERROR;

export { SIGN_IN_METHOD_SSO_REQUIRED_ERROR };

/**
 * The sign-in methods a signup step-up can ask for, in display order. Bouncer may list other
 * methods; Cloud shows only these.
 */
export const SIGNUP_STEP_UP_METHODS = UTS_SIGNUP_STEP_UP_PROVIDERS;
export type SignupStepUpMethod = (typeof SIGNUP_STEP_UP_METHODS)[number];

/** The known step-up methods among `values`, in display order and without duplicates. */
export function knownSignupStepUpMethods(values: Iterable<string>): SignupStepUpMethod[] {
  const present = new Set(values);
  return SIGNUP_STEP_UP_METHODS.filter(method => present.has(method));
}

export const hosted_domain_specials = {
  non_workspace_google_account: '@@personal@@',
  anaconda: '@@anaconda@@',
  apple: '@@apple@@',
  github: '@@github@@',
  gitlab: '@@gitlab@@',
  linkedin: '@@linkedin@@',
  discord: '@@discord@@',
  openai: '@@openai@@',
  claude: '@@claude@@',
  email: '@@email@@',
  fake_devonly: '@@fake@@',
  kilocode_admin: 'kilocode.ai',
} as const;

/** Trusted corporate email domains shared by platform-admin and sales-demo checks. */
export const CORPORATE_EMAIL_DOMAINS = [
  hosted_domain_specials.kilocode_admin,
  'anaconda.com',
] as const;

// Development organization constants (only used in dev mode)
// Uses hosted_domain_specials.kilocode_admin as the SSO domain
// Note: Must be a valid UUID format (Zod validation requires specific bit patterns)
// Using all zeros UUID which is explicitly allowed by Zod's UUID validator
export const DEV_ORG_ID = '00000000-0000-0000-0000-000000000000';
export const DEV_ORG_NAME = 'Kilocode Local';
export const SSO_SIGNIN_PATH = '/users/sign_in';
