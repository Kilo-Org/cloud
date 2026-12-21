import { i18n } from '@/i18n';
import { type AuthProviderId } from '@kilocode/app-shared/auth';

/**
 * What a sign-in method is called on every surface that lists or names one.
 *
 * Exhaustive over the shared provider-id contract: adding a provider id fails
 * typecheck here until its catalog key is named.
 */
const PROVIDER_LABEL_KEYS = {
  anaconda: 'profile.providerAnaconda',
  apple: 'profile.providerApple',
  claude: 'profile.providerClaude',
  discord: 'profile.providerDiscord',
  email: 'common.email',
  'fake-login': 'profile.providerTestAccount',
  github: 'common.github',
  gitlab: 'common.gitlab',
  google: 'profile.providerGoogle',
  linkedin: 'profile.providerLinkedin',
  openai: 'profile.providerChatgpt',
  passkey: 'profile.passkeyDefaultName',
  workos: 'profile.providerEnterpriseSso',
} as const satisfies Record<AuthProviderId, string>;

const PROVIDER_LABEL_MAP = new Map<string, string>(Object.entries(PROVIDER_LABEL_KEYS));

/** A sign-in provider id as the person knows it, in the active language; an unknown id passes through. */
export function providerLabel(provider: string): string {
  const key = PROVIDER_LABEL_MAP.get(provider);
  return key === undefined ? provider : i18n.t(key);
}
