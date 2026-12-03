import 'server-only';

import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { bitbucket_code_review_grants } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { createGitForgeGrant, gitForgeIssuer, type GitForgeIssuer } from '../git-forge-grants';
import type { BitbucketCodeReviewWorkspaceIdentity } from './token-service-client';

/**
 * The Bitbucket Code Reviewer's issuer selector (`gitForgeIssuer` modes). `enroll`: enabling Code
 * Reviewer gives and stores the organization's grant, and disabling or disconnecting ends it, while
 * the operations keep the legacy token. `uts`: the same, and every operation mints its own scope
 * from that grant. Unset or `legacy`: no grant is created, read or ended.
 */
export function bitbucketCodeReviewIssuer(): GitForgeIssuer {
  return gitForgeIssuer('BITBUCKET_CODE_REVIEW_TOKEN_ISSUER');
}

export type BitbucketCodeReviewGrant = { grantId: string; kiloUserId: string };

/** The live grant stored for exactly this organization, integration and workspace, or null. */
export async function liveBitbucketCodeReviewGrant(input: {
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
}): Promise<BitbucketCodeReviewGrant | null> {
  const [row] = await db
    .select({
      grantId: bitbucket_code_review_grants.grant_id,
      kiloUserId: bitbucket_code_review_grants.kilo_user_id,
    })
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
  await db.transaction(async tx => {
    await tx
      .update(bitbucket_code_review_grants)
      .set({ revoked_at: sql`now()` })
      .where(
        and(
          eq(bitbucket_code_review_grants.platform_integration_id, input.workspace.integrationId),
          isNull(bitbucket_code_review_grants.revoked_at)
        )
      );
    await tx.insert(bitbucket_code_review_grants).values({
      grant_id: created.grantId,
      organization_id: input.organizationId,
      platform_integration_id: input.workspace.integrationId,
      workspace_uuid: input.workspace.workspaceUuid,
      kilo_user_id: input.userId,
    });
  });
  return { kind: 'enrolled' };
}

/** Ends every live Code Reviewer grant of the organization; git-token-service then refuses it. */
export async function revokeBitbucketCodeReviewGrants(organizationId: string): Promise<void> {
  await db
    .update(bitbucket_code_review_grants)
    .set({ revoked_at: sql`now()` })
    .where(
      and(
        eq(bitbucket_code_review_grants.organization_id, organizationId),
        isNull(bitbucket_code_review_grants.revoked_at)
      )
    );
}
