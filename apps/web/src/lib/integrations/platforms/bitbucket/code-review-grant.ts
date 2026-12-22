import 'server-only';

import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import {
  agent_configs,
  bitbucket_code_review_grants,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { and, eq, exists, inArray, isNull, sql } from 'drizzle-orm';
import { bitbucketCodeReviewerLifecycleLockKey } from '@/lib/code-reviews/db/code-reviews';
import { createGitForgeGrant, endBitbucketCodeReviewWorkflowGrant } from '../git-forge-grants';
import {
  BitbucketWorkspaceAccessTokenOrganizationAuthorizationError,
  type BitbucketOrganizationManagerAuthority,
  hasDirectOrganizationManagerRole,
  hasEffectiveBitbucketCodeReviewManagerRole,
  lockBitbucketWorkspaceAccessTokenOrganization,
  requireBitbucketWorkspaceAccessTokenOrganizationManager,
  setBitbucketEnrollmentTimeouts,
} from './workspace-access-token-organization-authorization';
import {
  recordBitbucketGrantRetirementIntentsInTx,
  retireRecordedBitbucketAutoEnrollOrphan,
  settleBitbucketAutoEnrollMint,
  type BitbucketGrantRetirementIntent,
} from './auto-enroll-orphans';
import { BITBUCKET_WORKSPACE_DISCONNECTING_KEY } from './metadata';

async function lockCodeReviewEnrollment(
  tx: DrizzleTransaction,
  organizationId: string,
  integrationId: string
) {
  // Disable takes only the lifecycle lock; bind takes it after the organization and membership.
  await lockBitbucketWorkspaceAccessTokenOrganization(tx, organizationId);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${bitbucketCodeReviewerLifecycleLockKey(integrationId)}, 0))`
  );
}

/** The Bitbucket workspace a code-review grant or token-service call is bound to. */
export type BitbucketCodeReviewWorkspaceIdentity = {
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
};

/** The live grant stored for exactly this organization, integration and workspace, or null. */
export async function liveBitbucketCodeReviewGrant(
  input: { organizationId: string; workspace: BitbucketCodeReviewWorkspaceIdentity },
  connection: DrizzleConnection = db
): Promise<{ grantId: string } | null> {
  const [row] = await connection
    .select({ grantId: bitbucket_code_review_grants.grant_id })
    .from(bitbucket_code_review_grants)
    .innerJoin(organizations, eq(organizations.id, bitbucket_code_review_grants.organization_id))
    .where(
      and(
        eq(bitbucket_code_review_grants.organization_id, input.organizationId),
        eq(bitbucket_code_review_grants.platform_integration_id, input.workspace.integrationId),
        eq(bitbucket_code_review_grants.workspace_uuid, input.workspace.workspaceUuid),
        isNull(bitbucket_code_review_grants.revoked_at),
        isNull(organizations.deleted_at)
      )
    )
    .limit(1);
  return row ?? null;
}

/** The repository a Code Reviewer read names, when the operation is repository-scoped. */
export type BitbucketCodeReviewGrantRepository = {
  repositoryUuid: string;
  repositoryFullName: string;
};

export type BitbucketCodeReviewGrantResolution =
  | { kind: 'bound'; grantId: string }
  | { kind: 'revoked' }
  | { kind: 'unenrolled' }
  | { kind: 'refused' };

/**
 * The grant state for exactly this organization, integration and workspace: a live matching row is
 * the binding. Any other row on the integration — revoked, or for another organization, workspace or
 * revoked generation — means the integration carried a binding, so it is final and never falls back.
 * Only an integration with no row at all may be unenrolled, and then only while the live integration
 * and (for repository reads) the selection still admit the operation.
 */
export async function resolveBitbucketCodeReviewGrant(input: {
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
  repository?: BitbucketCodeReviewGrantRepository;
}): Promise<BitbucketCodeReviewGrantResolution> {
  const [organization] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!organization) return { kind: 'refused' };
  const rows = await db
    .select({
      grantId: bitbucket_code_review_grants.grant_id,
      organizationId: bitbucket_code_review_grants.organization_id,
      workspaceUuid: bitbucket_code_review_grants.workspace_uuid,
      revokedAt: bitbucket_code_review_grants.revoked_at,
    })
    .from(bitbucket_code_review_grants)
    .where(eq(bitbucket_code_review_grants.platform_integration_id, input.workspace.integrationId));
  const live = rows.find(
    row =>
      row.revokedAt === null &&
      row.organizationId === input.organizationId &&
      row.workspaceUuid === input.workspace.workspaceUuid
  );
  if (live) return { kind: 'bound', grantId: live.grantId };
  if (rows.length > 0) return { kind: 'revoked' };

  // Never enrolled: recheck the receiver's own admission so an enrollment, reconnect or repository
  // deselection between the Web read and dispatch converges here too.
  const repository = input.repository;
  const selected =
    repository &&
    db
      .select({ id: agent_configs.id })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, input.organizationId),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, 'bitbucket'),
          eq(agent_configs.is_enabled, true),
          sql`${agent_configs.config}->'selected_repository_ids' @> jsonb_build_array(${repository.repositoryUuid}::text)`
        )
      );
  const [integration] = await db
    .select({ id: platform_integrations.id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, input.workspace.integrationId),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        eq(platform_integrations.platform, 'bitbucket'),
        eq(platform_integrations.integration_type, 'workspace_access_token'),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.auth_invalid_at),
        eq(platform_integrations.platform_account_id, input.workspace.workspaceUuid),
        eq(platform_integrations.platform_account_login, input.workspace.workspaceSlug),
        repository &&
          sql`${platform_integrations.repositories} @> jsonb_build_array(jsonb_build_object('id', ${repository.repositoryUuid}::text, 'full_name', ${repository.repositoryFullName}::text))`,
        selected && exists(selected)
      )
    )
    .limit(1);
  return integration ? { kind: 'unenrolled' } : { kind: 'refused' };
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
  authority?: BitbucketOrganizationManagerAuthority;
}): Promise<BitbucketCodeReviewEnrollment> {
  if (input.authority === 'staff') {
    if (!input.keepLive) return { kind: 'denied' };
    try {
      return await db.transaction(async tx => {
        await requireBitbucketWorkspaceAccessTokenOrganizationManager(
          tx,
          input.organizationId,
          input.userId,
          'staff'
        );
        return { kind: (await liveBitbucketCodeReviewGrant(input, tx)) ? 'enrolled' : 'denied' };
      });
    } catch (error) {
      if (error instanceof BitbucketWorkspaceAccessTokenOrganizationAuthorizationError)
        return { kind: 'denied' };
      throw error;
    }
  }
  if (input.keepLive && (await liveBitbucketCodeReviewGrant(input))) {
    const authorized = await db.transaction(tx =>
      hasEffectiveBitbucketCodeReviewManagerRole(tx, input.organizationId, input.userId)
    );
    return {
      kind:
        authorized === 'authorized'
          ? 'enrolled'
          : authorized === 'contended'
            ? 'unavailable'
            : 'denied',
    };
  }
  const created = await createGitForgeGrant(input.headers, input.userId, {
    scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES),
    org: input.organizationId,
  });
  if (created.kind !== 'created') {
    // The browser consent mint never reports a revoked subject; only the audited migration does.
    return created.kind === 'unavailable' ? created : { kind: 'denied' };
  }

  const orphan = (grantId: string): BitbucketGrantRetirementIntent => ({
    platform: 'bitbucketCodeReview',
    organizationId: input.organizationId,
    integrationId: input.workspace.integrationId,
    grantId,
  });
  let result;
  try {
    result = await db.transaction(async tx => {
      const access = await hasEffectiveBitbucketCodeReviewManagerRole(
        tx,
        input.organizationId,
        input.userId
      );
      if (access !== 'authorized') return { kind: access };
      await lockCodeReviewEnrollment(tx, input.organizationId, input.workspace.integrationId);
      const [integration] = await tx
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.id, input.workspace.integrationId),
            eq(platform_integrations.owned_by_organization_id, input.organizationId),
            sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`
          )
        )
        .for('update');
      if (!integration) return { kind: 'refused' as const };
      const grants = await tx
        .select({
          grantId: bitbucket_code_review_grants.grant_id,
          workspaceUuid: bitbucket_code_review_grants.workspace_uuid,
          revokedAt: bitbucket_code_review_grants.revoked_at,
        })
        .from(bitbucket_code_review_grants)
        .where(
          and(
            eq(bitbucket_code_review_grants.organization_id, input.organizationId),
            eq(bitbucket_code_review_grants.platform_integration_id, input.workspace.integrationId)
          )
        )
        .for('update');
      const live = grants.filter(grant => grant.revokedAt === null);
      // Rechecked under the lock: a live grant another writer bound first keeps the save from
      // replacing it. The interactive mint is retired after this transaction instead.
      if (
        input.keepLive &&
        live.some(grant => grant.workspaceUuid === input.workspace.workspaceUuid)
      ) {
        return { kind: 'kept_live' as const };
      }
      // The database swaps the binding atomically: the live rows become revoked and the new one
      // is inserted in one transaction. UTS retirement runs only after this commits.
      const replaced = live.map(grant => orphan(grant.grantId));
      if (live.length > 0) {
        await recordBitbucketGrantRetirementIntentsInTx(tx, replaced);
        await tx
          .update(bitbucket_code_review_grants)
          .set({ revoked_at: sql`now()` })
          .where(
            inArray(
              bitbucket_code_review_grants.grant_id,
              live.map(grant => grant.grantId)
            )
          );
      }
      await tx.insert(bitbucket_code_review_grants).values({
        grant_id: created.grantId,
        organization_id: input.organizationId,
        platform_integration_id: input.workspace.integrationId,
        workspace_uuid: input.workspace.workspaceUuid,
        kilo_user_id: input.userId,
      });
      return { kind: 'replaced' as const, replaced };
    });
  } catch (error) {
    // A transaction error does not prove rollback: settle checks for a committed binding.
    await settleBitbucketAutoEnrollMint(orphan(created.grantId));
    throw error;
  }
  if (result.kind !== 'replaced') {
    await settleBitbucketAutoEnrollMint(orphan(created.grantId));
    return {
      kind:
        result.kind === 'kept_live'
          ? 'enrolled'
          : result.kind === 'contended'
            ? 'unavailable'
            : 'denied',
    };
  }
  await Promise.all(result.replaced.map(retireRecordedBitbucketAutoEnrollOrphan));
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

export type BitbucketCodeReviewGrantEnrollment = 'enrolled' | 'skipped';

/**
 * Binds a grant to an enabled Code Reviewer config whose live workspace integration never carried
 * a grant row. Unlike {@link enrollBitbucketCodeReviewGrant} it never revokes a previous binding:
 * any existing row, a revoked one included, is a final binding and refuses the write. The caller
 * mints outside this transaction; `skipped` means the caller must end the minted grant, because a
 * concurrent enrollment, a disable, a disconnect or a workspace replacement owns the config now.
 */
export async function enrollUnenrolledBitbucketCodeReviewGrant(input: {
  organizationId: string;
  configId: string;
  integrationId: string;
  workspaceUuid: string;
  userId: string;
  grantId: string;
  deadlineAt?: number;
}): Promise<BitbucketCodeReviewGrantEnrollment> {
  return db.transaction(async tx => {
    const remainingMs = input.deadlineAt === undefined ? 3_000 : input.deadlineAt - Date.now();
    if (remainingMs <= 0) return 'skipped';
    await setBitbucketEnrollmentTimeouts(tx, remainingMs);
    if (!(await hasDirectOrganizationManagerRole(tx, input.organizationId, input.userId))) {
      return 'skipped';
    }
    await lockCodeReviewEnrollment(tx, input.organizationId, input.integrationId);
    const [config] = await tx
      .select({ id: agent_configs.id })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.id, input.configId),
          eq(agent_configs.owned_by_organization_id, input.organizationId),
          eq(agent_configs.platform, 'bitbucket'),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.is_enabled, true)
        )
      )
      .for('update');
    if (!config) return 'skipped';
    const [integration] = await tx
      .select({ workspaceUuid: platform_integrations.platform_account_id })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.owned_by_organization_id, input.organizationId),
          eq(platform_integrations.integration_status, 'active'),
          isNull(platform_integrations.auth_invalid_at),
          sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`
        )
      )
      .for('update');
    if (integration?.workspaceUuid !== input.workspaceUuid) return 'skipped';
    const [existing] = await tx
      .select({ id: bitbucket_code_review_grants.id })
      .from(bitbucket_code_review_grants)
      .where(eq(bitbucket_code_review_grants.platform_integration_id, input.integrationId))
      .limit(1);
    if (existing) return 'skipped';
    if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) return 'skipped';
    const [inserted] = await tx
      .insert(bitbucket_code_review_grants)
      .values({
        grant_id: input.grantId,
        organization_id: input.organizationId,
        platform_integration_id: input.integrationId,
        workspace_uuid: input.workspaceUuid,
        kilo_user_id: input.userId,
      })
      .onConflictDoNothing()
      .returning({ id: bitbucket_code_review_grants.id });
    return inserted ? 'enrolled' : 'skipped';
  });
}
