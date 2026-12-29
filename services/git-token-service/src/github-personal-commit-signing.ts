import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { resolveGitHubPersonalCommitSigningAllowlist } from '@kilocode/worker-utils/personal-commit-signing';

/** The Worker values the personal commit-signing rollout allowlist reads. */
export type GitHubPersonalCommitSigningAllowlistEnv = {
  HYPERDRIVE?: Hyperdrive;
  GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS?: string;
  GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS?: string;
};

/** Axiom event for a rollout check that could not read organization membership. */
export const GITHUB_PERSONAL_COMMIT_SIGNING_ALLOWLIST_UNAVAILABLE_EVENT =
  'github_personal_commit_signing_allowlist_unavailable';

export function logPersonalCommitSigningAllowlistUnavailable(
  reason: 'database_not_configured' | 'membership_lookup_failed'
) {
  // The event carries no user or organization id: it is countable, and the
  // refusal it explains is already visible from the caller's own fixed reason.
  console.warn(
    JSON.stringify({
      event: GITHUB_PERSONAL_COMMIT_SIGNING_ALLOWLIST_UNAVAILABLE_EVENT,
      reason,
    })
  );
}

export function buildPersonalCommitSigningMembershipQuery(
  db: Pick<WorkerDb, 'select'>,
  kiloUserId: string,
  organizationIds: readonly string[]
) {
  return db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(
      and(
        eq(organization_memberships.kilo_user_id, kiloUserId),
        inArray(organization_memberships.organization_id, [...organizationIds]),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
}

/**
 * Whether the rollout allowlist enables personal commit signing for this
 * account. A listed user id answers without a query, and so does a value that
 * enrolls no organization; only an enrolled organization needs the membership
 * read, which reuses the caller's connection when it already has one.
 *
 * The read fails closed: a missing database binding or a failed query refuses
 * the account and logs one structured warning.
 */
export async function isPersonalCommitSigningEnabledForUser(
  env: GitHubPersonalCommitSigningAllowlistEnv,
  kiloUserId: string,
  db?: Pick<WorkerDb, 'select'>
): Promise<boolean> {
  const allowlist = resolveGitHubPersonalCommitSigningAllowlist({
    enabledUserIds: env.GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS,
    enabledOrganizationIds: env.GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS,
    kiloUserId,
  });
  if (allowlist.decision !== 'organization_membership') {
    return allowlist.decision === 'enabled';
  }

  const database =
    db ??
    (env.HYPERDRIVE
      ? getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 })
      : undefined);
  if (!database) {
    logPersonalCommitSigningAllowlistUnavailable('database_not_configured');
    return false;
  }

  try {
    const [membership] = await buildPersonalCommitSigningMembershipQuery(
      database,
      kiloUserId,
      allowlist.organizationIds
    );
    return membership !== undefined;
  } catch {
    logPersonalCommitSigningAllowlistUnavailable('membership_lookup_failed');
    return false;
  }
}
