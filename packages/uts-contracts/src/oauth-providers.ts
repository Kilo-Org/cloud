/**
 * The providers a user signs in with through an OAuth or OpenID Connect redirect.
 *
 * Kept free of runtime dependencies so other packages can share the provider list
 * without pulling in the contract's schema dependencies.
 */
export const UTS_OAUTH_PROVIDERS = [
  'google',
  'openai',
  'anthropic',
  'anaconda',
  'apple',
  'github',
  'gitlab',
  'discord',
  'linkedin',
] as const;

export type UtsOAuthProvider = (typeof UTS_OAUTH_PROVIDERS)[number];
