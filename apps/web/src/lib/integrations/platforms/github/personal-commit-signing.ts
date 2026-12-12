import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organization_memberships } from '@kilocode/db/schema';
import {
  GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS,
  GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS,
} from '@kilocode/web-shared/lib/config.server';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { resolveGitHubPersonalCommitSigningAllowlist } from '@kilocode/worker-utils/personal-commit-signing';

/**
 * Whether this account may use personal GitHub commit signing right now. The
 * Web app refuses key writes and hides generation when it is false; the token
 * service withholds and refuses signatures from the same allowlist.
 *
 * A listed user id enables the account without a query. Otherwise one
 * membership read decides an enrolled organization; a failed read refuses the
 * account, because a rollout check must never enable a key it cannot verify.
 */
export async function isGitHubUserSigningKeyEnabled(kiloUserId: string): Promise<boolean> {
  const allowlist = resolveGitHubPersonalCommitSigningAllowlist({
    enabledUserIds: GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS,
    enabledOrganizationIds: GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS,
    kiloUserId,
  });
  if (allowlist.decision !== 'organization_membership') {
    return allowlist.decision === 'enabled';
  }

  try {
    const [membership] = await db
      .select({ id: organization_memberships.id })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.kilo_user_id, kiloUserId),
          inArray(organization_memberships.organization_id, [...allowlist.organizationIds])
        )
      )
      .limit(1);
    return membership !== undefined;
  } catch {
    logExceptInTest(
      JSON.stringify({
        event: 'github_personal_commit_signing_allowlist_unavailable',
        reason: 'membership_lookup_failed',
      })
    );
    return false;
  }
}
