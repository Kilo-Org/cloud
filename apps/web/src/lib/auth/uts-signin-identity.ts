import { and, eq } from 'drizzle-orm';
import { user_auth_provider as methods } from '@kilocode/db/schema';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { providerSubjectKeys, type UtsOAuthProvider } from '@kilocode/uts-contracts';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { webProviderIdForUtsProvider } from '@kilocode/web-shared/lib/auth/constants';

/** A UTS provider name in Web's `user_auth_provider.provider` vocabulary. */
export function webAuthProviderId(provider: UtsOAuthProvider | 'workos' | 'email'): AuthProviderId {
  return webProviderIdForUtsProvider(provider);
}

/**
 * The exact provider subject Web stores. OpenAI and Claude subjects are issuer-qualified so a
 * `sub` from another issuer can never collide with theirs.
 */
export function webProviderAccountId(
  provider: UtsOAuthProvider | 'workos' | 'email',
  subject: string
): string {
  const [bare, qualified] = providerSubjectKeys(provider, subject, CLAUDE_OIDC_ISSUER);
  return qualified ?? bare;
}

/** The `user_auth_provider` row an exact provider identity resolves to. */
export function exactProviderKey(provider: UtsOAuthProvider | 'workos' | 'email', subject: string) {
  return and(
    eq(methods.provider, webAuthProviderId(provider)),
    eq(methods.provider_account_id, webProviderAccountId(provider, subject))
  );
}
