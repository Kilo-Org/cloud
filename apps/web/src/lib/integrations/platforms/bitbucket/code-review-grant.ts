import 'server-only';

import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { bitbucket_code_review_grants } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  createGitForgeGrant,
  endBitbucketCodeReviewWorkflowGrant,
  gitForgeIssuer,
  type GitForgeIssuer,
} from '../git-forge-grants';

/** The Bitbucket workspace a code-review grant or token-service call is bound to. */
export type BitbucketCodeReviewWorkspaceIdentity = {
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
};

/**
 * The Bitbucket Code Reviewer's issuer selector (`gitForgeIssuer` modes). `enroll`: enabling Code
 * Reviewer gives and stores the organization's grant, and disabling or disconnecting ends it, while
 * the operations keep the legacy token. `uts`: the same, and every operation mints its own scope
 * from that grant. Unset or `legacy`: no grant is created, read or ended.
 */
export function bitbucketCodeReviewIssuer(): GitForgeIssuer {
  return gitForgeIssuer('BITBUCKET_CODE_REVIEW_TOKEN_ISSUER');
}

/** The live grant stored for exactly this organization, integration and workspace, or null. */
export async function liveBitbucketCodeReviewGrant(input: {
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
}): Promise<{ grantId: string } | null> {
  const [row] = await db
    .select({ grantId: bitbucket_code_review_grants.grant_id })
    .from(bitbucket_code_review_grants)
    .where(
      and(
        eq(bitbucket_code_review_grants.organization_id, input.organizationId),
        eq(bitbucket_code_review_grants.platform_integration_id, input.workspace.integrationId),
        eq(bitbucket_code_review_grants.workspace_uuid, input.workspace.workspaceUuid),
        isNull(bitbucket_code_review_grants.revoked_at)
      )
    )
    .limit(1);
  return row ?? null;
}

export type BitbucketCodeReviewEnrollment =
  | { kind: 'enrolled' }
  | { kind: 'denied' }
  | { kind: 'unavailable' };

/**
 * Gives the organization's Code Reviewer grant from the signed-in manager's live UTS browser
 * session and stores it for the integration and workspace, replacing a previous grant. With
 * `keepLive`, an existing live grant for the same integration and workspace is kept instead.
 * The grant is never made from a webhook or any other identity than the browser session's own.
 */
export async function enrollBitbucketCodeReviewGrant(input: {
  headers: Headers;
  userId: string;
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
  keepLive: boolean;
}): Promise<BitbucketCodeReviewEnrollment> {
  if (input.keepLive && (await liveBitbucketCodeReviewGrant(input)) !== null) {
    return { kind: 'enrolled' };
  }
  const created = await createGitForgeGrant(input.headers, input.userId, {
    scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
    org: input.organizationId,
  });
  if (created.kind !== 'created') return created;
  await revokeBitbucketCodeReviewGrants(input.organizationId, input.workspace.integrationId);
  await db.insert(bitbucket_code_review_grants).values({
    grant_id: created.grantId,
    organization_id: input.organizationId,
    platform_integration_id: input.workspace.integrationId,
    workspace_uuid: input.workspace.workspaceUuid,
    kilo_user_id: input.userId,
  });
  return { kind: 'enrolled' };
}

export async function revokeBitbucketCodeReviewGrants(
  organizationId: string,
  integrationId?: string
): Promise<void> {
  const grants = await db
    .select({ id: bitbucket_code_review_grants.grant_id })
    .from(bitbucket_code_review_grants)
    .where(
      and(
        eq(bitbucket_code_review_grants.organization_id, organizationId),
        integrationId === undefined
          ? undefined
          : eq(bitbucket_code_review_grants.platform_integration_id, integrationId),
        isNull(bitbucket_code_review_grants.revoked_at)
      )
    );
  if (grants.length === 0) return;

  // Keep the binding retryable until UTS confirms retirement and can no longer mint it.
  await Promise.all(
    grants.map(({ id }) => endBitbucketCodeReviewWorkflowGrant(id, organizationId))
  );
  await db
    .update(bitbucket_code_review_grants)
    .set({ revoked_at: sql`now()` })
    .where(
      inArray(
        bitbucket_code_review_grants.grant_id,
        grants.map(({ id }) => id)
      )
    );
}
