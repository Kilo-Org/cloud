import { eq } from 'drizzle-orm';
import { kilocode_users, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { prepareCloudAgentWorkflowUser } from '@/lib/auth/cloud-agent-workflow-user';
import { generateCloudAgentWorkflowToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import type { Owner } from './core';

/**
 * Mint the workflow token a code-review session authenticates with. The dispatch
 * payload and the automatic fresh-session retry share this one claim set, so a
 * retry cannot drift from the owner, organization, audience or token source of
 * the dispatch it repeats. The lifetime stays at one hour: a retry mints a new
 * token instead of extending the original one.
 */
export async function mintCodeReviewWorkflowToken(user: User, owner: Owner): Promise<string> {
  return await generateCloudAgentWorkflowToken(await prepareCloudAgentWorkflowUser(user), {
    organizationId: owner.type === 'org' ? owner.id : undefined,
    tokenSource: 'code-review',
    botId: 'reviewer',
    expiresIn: TOKEN_EXPIRY.oneHour,
  });
}

/**
 * Mint the token for an automatic fresh-session retry of a review. The original
 * dispatch token expires one hour after it was minted, so a retry that starts
 * later must not reuse it. Returns null when the owner's user cannot be loaded
 * or the token cannot be minted; the caller must then skip the retry instead of
 * dispatching one that fails authentication.
 */
export async function mintRetryWorkflowToken(
  reviewId: string,
  owner: Owner
): Promise<string | null> {
  try {
    const [user] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, owner.userId))
      .limit(1);

    if (!user) {
      warnExceptInTest('[mintRetryWorkflowToken] Owner user not found; retry not dispatched', {
        reviewId,
        ownerType: owner.type,
      });
      return null;
    }

    return await mintCodeReviewWorkflowToken(user, owner);
  } catch (error) {
    warnExceptInTest('[mintRetryWorkflowToken] Token mint failed; retry not dispatched', {
      reviewId,
      ownerType: owner.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
