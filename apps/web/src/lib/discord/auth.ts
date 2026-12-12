import 'server-only';
import { ensureBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import type { Owner } from '@/lib/integrations/core/types';

/**
 * Generate an auth token for the given owner (user or organization).
 * For Discord, we don't have a direct email mapping from Discord users to Kilo users,
 * so org-owned integrations always use a bot user for auth.
 */
export async function getDiscordBotAuthTokenForOwner(
  owner: Owner
): Promise<{ authToken: string; userId: string } | { error: string }> {
  let authToken: string | undefined;
  let userId: string | undefined;

  if (owner.type === 'org') {
    // For organizations, use a dedicated bot user
    const user = await ensureBotUserForOrg(owner.id, 'discord-bot');
    authToken = await generateApiToken(
      user,
      { botId: 'discord-bot', internalApiUse: true },
      { expiresIn: TOKEN_EXPIRY.oneHour }
    );
    userId = user.id;
  } else {
    const user = await findUserById(owner.id);
    if (user) {
      authToken = await generateApiToken(
        user,
        { internalApiUse: true },
        { expiresIn: TOKEN_EXPIRY.oneHour }
      );
      userId = user.id;
    }
  }

  if (!authToken || !userId) {
    return { error: `Discord bot user not found for ID: ${owner.id} and type: ${owner.type}` };
  }

  return { authToken, userId };
}
