import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { bitbucket_code_review_grants } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';

/**
 * The binding a Bitbucket Code Reviewer UTS token must match: its `sid` (the workflow grant), its
 * `sub` and `org`, and the integration and workspace the request names.
 */
export type BitbucketCodeReviewGrantBinding = {
  grantId: string;
  organizationId: string;
  kiloUserId: string;
  integrationId: string;
  workspaceUuid: string;
};

export function buildBitbucketCodeReviewGrantQuery(
  db: WorkerDb,
  binding: BitbucketCodeReviewGrantBinding
) {
  return db
    .select({ id: bitbucket_code_review_grants.id })
    .from(bitbucket_code_review_grants)
    .where(
      and(
        eq(bitbucket_code_review_grants.grant_id, binding.grantId),
        eq(bitbucket_code_review_grants.organization_id, binding.organizationId),
        eq(bitbucket_code_review_grants.kilo_user_id, binding.kiloUserId),
        eq(bitbucket_code_review_grants.platform_integration_id, binding.integrationId),
        eq(bitbucket_code_review_grants.workspace_uuid, binding.workspaceUuid),
        isNull(bitbucket_code_review_grants.revoked_at)
      )
    )
    .limit(1);
}

/**
 * Whether the binding names the live Code Reviewer grant stored for that integration. A revoked,
 * replaced or deleted grant, or one given for another organization, user, integration or workspace,
 * is not live. Read only for a UTS token, so the legacy path runs no new query.
 */
export async function isLiveBitbucketCodeReviewGrant(
  env: { HYPERDRIVE: { connectionString: string } },
  binding: BitbucketCodeReviewGrantBinding
): Promise<boolean> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
  const [row] = await buildBitbucketCodeReviewGrantQuery(db, binding);
  return row !== undefined;
}
