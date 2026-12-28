/** Every authentication provider id, in the order web metadata and sign-in surfaces present it. */
export const AUTH_PROVIDER_IDS = [
  'anaconda',
  'email',
  'apple',
  'openai',
  'google',
  'github',
  'gitlab',
  'linkedin',
  'discord',
  'claude',
  'fake-login',
  'workos',
  'passkey',
] as const;

export type AuthProviderId = (typeof AUTH_PROVIDER_IDS)[number];
