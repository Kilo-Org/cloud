import 'server-only';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { findEffectiveOrganizationSsoStatus } from '@kilocode/worker-utils/organization-sso';
import type { Owner } from '@/lib/integrations/core/types';

/**
 * Generate an auth token for the given owner (user or organization).
 *
 * Organization-owned integrations authenticate as the authorized requesting
 * member (`requesterUserId`), so the gateway applies that member's spend cap,
 * domain blacklist, and group-scoped guardrails instead of a synthetic bot
 * account. Organizations whose effective SSO policy requires or cannot verify
 * SSO are refused before any legacy inference token is minted.
 */
export async function getDiscordBotAuthTokenForOwner(
  owner: Owner,
  requesterUserId?: string
): Promise<{ authToken: string; userId: string } | { error: string }> {
  const userId = owner.type === 'org' ? requesterUserId : owner.id;
  if (!userId) {
    return { error: `Discord bot requester not found for ID: ${owner.id} and type: ${owner.type}` };
  }

  const user = await findUserById(userId);
  if (!user) {
    return { error: `Discord bot user not found for ID: ${owner.id} and type: ${owner.type}` };
  }

  if (await isUserBlacklistedByDomain(user)) {
    return { error: 'Discord bot access is not allowed for this account domain' };
  }

  if (owner.type === 'org') {
    let ssoStatus: 'required' | 'not_required' | 'misconfigured';
    try {
      ssoStatus = await findEffectiveOrganizationSsoStatus(db, owner.id);
    } catch {
      return { error: 'Unable to verify organization SSO policy for this Discord integration' };
    }
    if (ssoStatus !== 'not_required') {
      return {
        error:
          'This organization requires SSO. Sign in through your organization’s SSO in Kilo before using the Discord bot.',
      };
    }
  }

  const authToken = await generateApiToken(
    user,
    { internalApiUse: true },
    { expiresIn: TOKEN_EXPIRY.oneHour }
  );
  return { authToken, userId: user.id };
}
