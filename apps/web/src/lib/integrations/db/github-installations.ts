import { retireInstallationBotGrants } from '@/lib/bot-grants';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import type {
  IntegrationPermissions,
  Owner,
  PlatformRepository,
} from '@/lib/integrations/core/types';
import {
  github_app_installations,
  github_installation_webhook_receipts,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import {
  getGitHubInstallationHolderRejectionReason,
  type GitHubInstallationHolderRejectionReason,
} from '@/lib/integrations/github/runtime-authorization';
import {
  canOrganizationCreateSharedGitHubConnection,
  canOrganizationUseMultipleGitHubInstallations,
  GITHUB_SHARED_CONNECTION_ADMISSION_KEY,
  getGitHubSharedConnectionAdmission,
  type GitHubSharedConnectionAdmission,
} from '@/lib/integrations/github/multiple-installations';
import { lockProviderOAuthOwnerRow } from '@/lib/integrations/provider-oauth-attempts';
import { parsePlatformRepositoryCache } from '@/lib/integrations/core/schemas';
import {
  effectiveAppTypeCondition,
  occupiesAnotherGitHubInstallationSlot,
  ownerCondition,
} from '@/lib/integrations/db/predicates';
import { getPostgresErrorCode, RETRYABLE_TRANSACTION_SQLSTATES } from '@/lib/db-errors';
import {
  cancelActiveCodeReviewsForIntegration,
  settleCancelledReviews,
} from '@/lib/code-reviews/db/code-reviews';
import { assertGitHubInstallationDeletable } from '@/lib/integrations/platforms/github/protected-installation';
import {
  fenceInstallationWorkGrants,
  removedWorkGrantRepositories,
} from '@kilocode/db/unattended-work-grants';
import {
  deleteGitHubReviewRepositoryAssignmentsForInstallation,
  isOrganizationInGitHubReviewFamily,
} from '@/lib/integrations/github/review-repository-assignments';

export type DbTransaction = DrizzleTransaction;

/**
 * Serializes every writer that must reason about the full set of tenant
 * associations for one GitHub App installation identity. Callers must run
 * inside a transaction; the lock is released at commit/rollback.
 */
export async function lockGitHubInstallationIdentity(
  tx: DbTransaction,
  appType: 'standard' | 'lite',
  installationId: string
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${appType}:${installationId}`}))`);
}

export type VerifiedGitHubInstallationData = {
  platformInstallationId: string;
  platformAccountId: string;
  platformAccountLogin: string;
  permissions: IntegrationPermissions | null;
  scopes: string[];
  repositoryAccess: string;
  repositories: PlatformRepository[] | null;
  installedAt: string;
  githubAppType: 'standard' | 'lite';
  kiloUserId: string;
  githubUserId: string;
  accountType: 'Organization' | 'User';
  pendingIntegrationId?: string;
};

/**
 * Why a workflow-role holder was demoted, as logged. `integration_status` is
 * logged as `inactive_status`, the long-standing value every other
 * inactive-status transfer already carried.
 */
export type GitHubWorkflowRoleTransferReason =
  | Exclude<GitHubInstallationHolderRejectionReason, 'integration_status'>
  | 'inactive_status';

/** One workflow-role demotion this connect performed, for logging after commit. */
export type GitHubWorkflowRoleTransfer = {
  installationId: string;
  appType: 'standard' | 'lite';
  integrationId: string;
  demotedTo: 'agent_only' | 'none';
  reason: GitHubWorkflowRoleTransferReason;
  successorOwner: string;
};

export type ConnectVerifiedGitHubInstallationResult =
  | { ok: true; integrationId: string }
  | {
      ok: false;
      reason:
        | 'claimed_by_other_owner'
        | 'shared_installation_disabled'
        | 'incompatible_workflow'
        | 'retryable_conflict'
        | 'multiple_installations_disabled'
        | 'installation_unavailable';
    };

/**
 * Result of a connect that ran in a caller-owned transaction. `roleTransfers`
 * lists the workflow-role demotions the transaction performed.
 *
 * A caller that supplied the transaction (via `connectVerifiedGitHubInstallation`'s
 * `transaction` parameter) MUST log them with `logGitHubWorkflowRoleTransfers`
 * only after that transaction has committed, because a rollback would otherwise
 * leave a logged transfer that never happened. Logging inside the transaction
 * cannot know whether it commits.
 */
export type ConnectVerifiedGitHubInstallationInTransactionResult =
  | { ok: true; integrationId: string; roleTransfers: GitHubWorkflowRoleTransfer[] }
  | Extract<ConnectVerifiedGitHubInstallationResult, { ok: false }>;

/** Logs committed workflow-role transfers. See the in-transaction result type. */
export function logGitHubWorkflowRoleTransfers(transfers: GitHubWorkflowRoleTransfer[]): void {
  for (const transfer of transfers) {
    logExceptInTest('[connectVerifiedGitHubInstallation] Workflow role transferred', transfer);
  }
}

function isCanonicalInstallationId(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value);
}

function mergeRepositoryCache(
  current: unknown,
  repositoriesAdded: PlatformRepository[] | undefined,
  repositoryIdsRemoved: number[] | undefined
): PlatformRepository[] {
  const removed = new Set(repositoryIdsRemoved ?? []);
  const retained = parsePlatformRepositoryCache(current).filter(
    repository => !removed.has(repository.id)
  );
  const additions = (repositoriesAdded ?? []).filter(repository => !removed.has(repository.id));
  return [
    ...retained.filter(repository => !additions.some(addition => addition.id === repository.id)),
    ...additions,
  ];
}

function renameRepositoryInCache(
  current: unknown,
  renamed: { id: number; name: string; full_name: string; private?: boolean }
): { repositories: PlatformRepository[]; changed: boolean } {
  const existing = parsePlatformRepositoryCache(current);
  let changed = false;
  const repositories = existing.map(repository => {
    if (repository.id !== renamed.id) return repository;
    const nextPrivate = renamed.private ?? repository.private;
    if (
      repository.name === renamed.name &&
      repository.full_name === renamed.full_name &&
      repository.private === nextPrivate
    ) {
      return repository;
    }
    changed = true;
    return {
      ...repository,
      name: renamed.name,
      full_name: renamed.full_name,
      private: nextPrivate,
    };
  });
  return { repositories, changed };
}

/**
 * Connects inside a caller-owned transaction. Logging a transfer needs a
 * commit, so this path only collects the transfers in `roleTransfers`; see
 * `ConnectVerifiedGitHubInstallationInTransactionResult` and
 * `logGitHubWorkflowRoleTransfers`.
 *
 * Declared before the owning overload so `ReturnType` and `jest.mocked` of this
 * function resolve to the owning result, which callers without a transaction
 * receive.
 */
export async function connectVerifiedGitHubInstallation(
  owner: Owner,
  data: VerifiedGitHubInstallationData,
  transaction: DbTransaction
): Promise<ConnectVerifiedGitHubInstallationInTransactionResult>;
/**
 * Connects a verified GitHub installation for `owner`, owning its transaction.
 * The workflow-role transfers this call committed are logged before it
 * resolves.
 */
export async function connectVerifiedGitHubInstallation(
  owner: Owner,
  data: VerifiedGitHubInstallationData
): Promise<ConnectVerifiedGitHubInstallationResult>;
export async function connectVerifiedGitHubInstallation(
  owner: Owner,
  data: VerifiedGitHubInstallationData,
  transaction?: DbTransaction
): Promise<
  ConnectVerifiedGitHubInstallationInTransactionResult | ConnectVerifiedGitHubInstallationResult
> {
  const execute = async (
    tx: DbTransaction
  ): Promise<ConnectVerifiedGitHubInstallationInTransactionResult> => {
    const roleTransfers: GitHubWorkflowRoleTransfer[] = [];
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
    await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = '60s'`);
    if (!isCanonicalInstallationId(data.platformInstallationId)) {
      return { ok: false, reason: 'installation_unavailable' };
    }
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${data.githubAppType}:${data.platformInstallationId}`}))`
    );
    const requiresOwnerCardinalityLock =
      owner.type === 'org' && !canOrganizationUseMultipleGitHubInstallations(owner.id);
    if (requiresOwnerCardinalityLock) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${owner.type}:${owner.id}`}))`);
    }
    const participantRows = await tx
      .select({
        userId: platform_integrations.owned_by_user_id,
        organizationId: platform_integrations.owned_by_organization_id,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          eq(platform_integrations.platform_installation_id, data.platformInstallationId),
          effectiveAppTypeCondition(data.githubAppType)
        )
      );
    const participants = new Map<string, Owner>();
    participants.set(`${owner.type}:${owner.id}`, owner);
    for (const participant of participantRows) {
      const participantOwner: Owner | null = participant.organizationId
        ? { type: 'org', id: participant.organizationId }
        : participant.userId
          ? { type: 'user', id: participant.userId }
          : null;
      if (participantOwner) {
        participants.set(`${participantOwner.type}:${participantOwner.id}`, participantOwner);
      }
    }
    for (const participant of [...participants.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      await lockProviderOAuthOwnerRow(tx, participant[1]);
    }
    if (requiresOwnerCardinalityLock) {
      const ownerIntegrations = await tx
        .select({
          installationId: platform_integrations.platform_installation_id,
          appType: platform_integrations.github_app_type,
        })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.owned_by_organization_id, owner.id),
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            // A locally disconnected connection has relinquished its slot; it
            // must not block attaching a different installation. This is
            // deliberately narrower than the holder rule the connection role
            // uses (`getGitHubInstallationHolderRejectionReason`): this check
            // decides how many installations the organization holds, and a
            // suspended association is restored to active by
            // `observeGitHubInstallationLifecycle`, so it must keep occupying
            // the slot.
            isNull(platform_integrations.github_disconnected_at)
          )
        );
      const hasAnotherInstallation = ownerIntegrations.some(integration =>
        occupiesAnotherGitHubInstallationSlot(integration, {
          installationId: data.platformInstallationId,
          appType: data.githubAppType,
        })
      );
      if (hasAnotherInstallation) {
        return { ok: false, reason: 'multiple_installations_disabled' };
      }
    }

    await tx
      .insert(github_app_installations)
      .values({
        github_app_type: data.githubAppType,
        installation_id: data.platformInstallationId,
        account_id: data.platformAccountId,
        account_login: data.platformAccountLogin,
        account_type: data.accountType,
        permissions: data.permissions,
        scopes: data.scopes,
        repository_access: data.repositoryAccess,
        repositories: data.repositories,
        repositories_synced_at: new Date().toISOString(),
        lifecycle_state: 'active',
        observed_at: new Date().toISOString(),
      })
      .onConflictDoNothing();

    const [canonical] = await tx
      .select()
      .from(github_app_installations)
      .where(
        and(
          eq(github_app_installations.github_app_type, data.githubAppType),
          eq(github_app_installations.installation_id, data.platformInstallationId)
        )
      )
      .for('update');
    if (
      !canonical ||
      canonical.lifecycle_state === 'deleted' ||
      canonical.lifecycle_state === 'suspended'
    ) {
      return { ok: false, reason: 'installation_unavailable' };
    }
    const now = new Date().toISOString();
    await tx
      .update(github_app_installations)
      .set({
        account_id: data.platformAccountId,
        account_login: data.platformAccountLogin,
        account_type: data.accountType,
        permissions: data.permissions,
        scopes: data.scopes,
        repository_access: data.repositoryAccess,
        repositories: data.repositories,
        repositories_synced_at: now,
        lifecycle_state: 'active',
        suspended_at: null,
        auth_invalid_at: null,
        auth_invalid_reason: null,
        observed_at: now,
        revision: sql`${github_app_installations.revision} + 1`,
        updated_at: now,
      })
      .where(eq(github_app_installations.id, canonical.id));

    const existingMatches = await tx
      .select({
        integration: platform_integrations,
        organizationDeletedAt: organizations.deleted_at,
        userRecordId: kilocode_users.id,
        userBlockedAt: kilocode_users.blocked_at,
        userBlockedReason: kilocode_users.blocked_reason,
      })
      .from(platform_integrations)
      .leftJoin(organizations, eq(platform_integrations.owned_by_organization_id, organizations.id))
      .leftJoin(kilocode_users, eq(platform_integrations.owned_by_user_id, kilocode_users.id))
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          eq(platform_integrations.platform_installation_id, data.platformInstallationId),
          effectiveAppTypeCondition(data.githubAppType)
        )
      )
      // PostgreSQL rejects `FOR UPDATE` over a nullable outer join, so the lock
      // covers the association rows only. The joined owner rows are read in the
      // same statement.
      .for('update', { of: platform_integrations });

    if (
      existingMatches.some(
        association =>
          association.integration.github_installation_id !== null &&
          association.integration.github_installation_id !== canonical.id
      )
    ) {
      return { ok: false, reason: 'installation_unavailable' };
    }
    const removedRepositories = removedWorkGrantRepositories(
      canonical.repositories,
      data.repositories
    );
    if (removedRepositories.length > 0) {
      await fenceInstallationWorkGrants(
        tx,
        existingMatches.map(({ integration }) => integration.id),
        removedRepositories
      );
    }
    const ownerMatches = existingMatches.filter(
      association =>
        (owner.type === 'user' && association.integration.owned_by_user_id === owner.id) ||
        (owner.type === 'org' && association.integration.owned_by_organization_id === owner.id)
    );
    if (ownerMatches.length > 1) {
      return { ok: false, reason: 'installation_unavailable' };
    }
    const existing = ownerMatches[0]?.integration;
    const otherOwnerAssociations = existingMatches.filter(
      association => association.integration.id !== existing?.id
    );
    // The role follows the associations that can act for the installation, which
    // is the eligibility rule runtime authorization applies: the owner
    // (personal record present and unblocked, organization not soft-deleted)
    // and the association (active status, no suspension, valid authorization,
    // no local disconnect). A row runtime authorization refuses must not hold
    // the role.
    const otherOwnerHolders = otherOwnerAssociations.filter(
      association => getGitHubInstallationHolderRejectionReason(association) === null
    );

    if (
      existing &&
      otherOwnerAssociations.length > 0 &&
      existing.github_installation_id !== canonical.id
    ) {
      return { ok: false, reason: 'installation_unavailable' };
    }

    const canRecoverLegacyWorkflow =
      existing?.github_connection_role === null &&
      existingMatches.length === 1 &&
      existing.integration_type === 'app' &&
      existing.integration_status !== INTEGRATION_STATUS.PENDING &&
      /^[1-9][0-9]*$/.test(data.platformInstallationId) &&
      existing.suspended_by !== 'migration-0205-github-dedup' &&
      !['github_dedup', 'pending_approval', 'completed_installation'].some(key =>
        Object.hasOwn(existing.metadata ?? {}, key)
      ) &&
      canonical.sharing_mode === 'exclusive' &&
      canonical.sharing_admission_checked_at === null &&
      (existing.github_installation_id === null ||
        (existing.integration_status === INTEGRATION_STATUS.ACTIVE &&
          existing.suspended_at === null &&
          existing.auth_invalid_at === null &&
          existing.github_disconnected_at === null));
    if (existing && existing.github_connection_role === null && !canRecoverLegacyWorkflow) {
      return { ok: false, reason: 'installation_unavailable' };
    }
    const roleFromOwnership: 'workflow' | 'agent_only' =
      existing?.github_connection_role === 'workflow' || otherOwnerHolders.length === 0
        ? 'workflow'
        : 'agent_only';

    // A personal owner does not take the workflow role from an organization.
    // The organization workflow connection definition
    // (`organizationWorkflowGitHubConnectionSql`) matches organization-owned
    // rows only, so an organization demoted here would lose its workflow
    // installation — Security Agent and review sync included — until its owner
    // disconnects, and the healthy personal holder would then block it from
    // recovering. An organization association relinquishes the installation
    // only by a local disconnect, which is also the condition the
    // single-installation slot check reads, so a suspended or auth-invalid
    // organization association keeps the role until its owner restores it.
    //
    // A soft-deleted organization is the exception: it has no restore path, so
    // it must not keep the installation from a personal claimant. The deletion
    // is read from the joined owner record above.
    //
    // A new personal association is refused while an organization still holds
    // the installation, and an existing personal association keeps the role it
    // already stores — including `workflow` when it holds that role.
    const organizationHoldsInstallation =
      owner.type === 'user' &&
      otherOwnerAssociations.some(
        association =>
          association.integration.owned_by_organization_id !== null &&
          association.integration.github_disconnected_at === null &&
          association.organizationDeletedAt === null
      );
    const role: 'workflow' | 'agent_only' =
      roleFromOwnership === 'workflow' &&
      organizationHoldsInstallation &&
      existing?.github_connection_role !== 'workflow'
        ? 'agent_only'
        : roleFromOwnership;
    if (!existing && role === 'agent_only' && owner.type !== 'org') {
      return { ok: false, reason: 'claimed_by_other_owner' };
    }

    if (role === 'workflow') {
      // The workflow role is single per installation identity
      // (`UQ_platform_integrations_github_workflow_identity`, a unique index on
      // `COALESCE(github_app_type, 'standard')` plus `platform_installation_id`
      // restricted to `github_connection_role = 'workflow'`), so the loop below
      // demotes only the peers that still store the role and fail the holder
      // rule, which is the runtime eligibility rule (owner and association).
      // A holding peer is never met: this association reached `workflow` either
      // because it already stored that role, which the same unique index denies
      // to every peer of the identity, or because no other association of the
      // identity passes `getGitHubInstallationHolderRejectionReason`.
      //
      // The demotion is a transfer, not a suspension, and nothing reverses it
      // on its own: `observeGitHubInstallationLifecycle` restores a suspended
      // association to active without touching its role, and runtime
      // authorization never promotes a holding secondary association. The
      // demoted owner regains the role by connecting again once the current
      // holder stops holding the installation, which is the same path a second
      // owner already follows. The write below leaves `updated_at` alone,
      // because that column is the tie-breaker of
      // `personalGitHubIntegrationOrder()` and the connection state of this
      // association did not change.
      //
      // The transfer is logged after commit, never here: a rollback of this
      // transaction would otherwise report a transfer that never happened.
      for (const association of otherOwnerAssociations) {
        if (association.integration.github_connection_role !== 'workflow') continue;
        const rejection = getGitHubInstallationHolderRejectionReason(association);
        if (rejection === null) continue;
        const demotedRole = association.integration.github_installation_id ? 'agent_only' : null;
        await tx
          .update(platform_integrations)
          .set({
            github_connection_role: demotedRole,
            updated_at: association.integration.updated_at,
          })
          .where(eq(platform_integrations.id, association.integration.id));
        await fenceInstallationWorkGrants(tx, [association.integration.id]);
        await retireInstallationBotGrants(tx, [association.integration.id]);
        roleTransfers.push({
          installationId: data.platformInstallationId,
          appType: data.githubAppType,
          integrationId: association.integration.id,
          demotedTo: demotedRole ?? 'none',
          reason: rejection === 'integration_status' ? 'inactive_status' : rejection,
          successorOwner: `${owner.type}:${owner.id}`,
        });
      }
      if (roleTransfers.length > 0) {
        // The reviews delegated inside the old holder's family belong to that
        // family, not to the organization that just took the workflow role.
        await deleteGitHubReviewRepositoryAssignmentsForInstallation(canonical.id, tx);
      }
    }

    const requiresSharingAdmission =
      role === 'agent_only' && (!existing || existing.github_disconnected_at !== null);
    let sharedConnectionAdmission: GitHubSharedConnectionAdmission | null = null;
    if (requiresSharingAdmission) {
      // A sibling or child organization of the workflow holder shares the
      // installation without the environment allowlist: the family is the
      // delegation boundary the repository assignments are written inside.
      const approved =
        owner.type === 'org' && canOrganizationCreateSharedGitHubConnection(owner.id);
      const familyAllowed =
        !approved &&
        owner.type === 'org' &&
        (await isOrganizationInGitHubReviewFamily(canonical.id, owner.id, tx));
      if (owner.type !== 'org' || (!approved && !familyAllowed)) {
        return { ok: false, reason: 'shared_installation_disabled' };
      }
      sharedConnectionAdmission = approved ? 'allowlist' : 'review_family';
      if (
        otherOwnerHolders.some(
          association =>
            !association.integration.github_installation_id ||
            !association.integration.github_connection_role
        )
      ) {
        return { ok: false, reason: 'installation_unavailable' };
      }
    } else if (
      role === 'agent_only' &&
      existing &&
      existing.github_disconnected_at === null &&
      !getGitHubSharedConnectionAdmission(existing.metadata)
    ) {
      if (owner.type === 'org' && canOrganizationCreateSharedGitHubConnection(owner.id)) {
        sharedConnectionAdmission = 'allowlist';
      } else if (
        owner.type === 'org' &&
        (await isOrganizationInGitHubReviewFamily(canonical.id, owner.id, tx))
      ) {
        sharedConnectionAdmission = 'review_family';
      }
    }

    const sharedConnectionAdmissionMetadata =
      sharedConnectionAdmission === null
        ? undefined
        : { [GITHUB_SHARED_CONNECTION_ADMISSION_KEY]: sharedConnectionAdmission };
    const sharedConnectionAdmissionUpdate =
      sharedConnectionAdmissionMetadata === undefined
        ? undefined
        : sql`(CASE WHEN jsonb_typeof(${platform_integrations.metadata}) = 'object' THEN ${platform_integrations.metadata} ELSE '{}'::jsonb END) || ${JSON.stringify(sharedConnectionAdmissionMetadata)}::jsonb`;
    const sharedConnectionAdmissionClearUpdate =
      role !== 'agent_only'
        ? sql`CASE WHEN jsonb_typeof(${platform_integrations.metadata}) = 'object' THEN ${platform_integrations.metadata} - ${GITHUB_SHARED_CONNECTION_ADMISSION_KEY} ELSE ${platform_integrations.metadata} END`
        : undefined;
    const sharedConnectionAdmissionUpdateValue =
      sharedConnectionAdmissionUpdate ?? sharedConnectionAdmissionClearUpdate;
    const values = {
      github_installation_id: canonical.id,
      github_connection_role: role,
      platform_account_id: data.platformAccountId,
      platform_account_login: data.platformAccountLogin,
      permissions: data.permissions,
      scopes: data.scopes,
      repository_access: data.repositoryAccess,
      repositories: data.repositories,
      repositories_synced_at: now,
      installed_at: data.installedAt,
      integration_status: INTEGRATION_STATUS.ACTIVE,
      suspended_at: null,
      suspended_by: null,
      auth_invalid_at: null,
      auth_invalid_reason: null,
      github_authorized_by_user_id: data.kiloUserId,
      github_authorized_user_id: data.githubUserId,
      github_authorized_at: now,
      updated_at: now,
    };
    if (existing) {
      await tx
        .update(platform_integrations)
        .set({
          ...values,
          github_disconnected_at: null,
          ...(sharedConnectionAdmissionUpdateValue
            ? { metadata: sharedConnectionAdmissionUpdateValue }
            : {}),
        })
        .where(eq(platform_integrations.id, existing.id));
      return { ok: true, integrationId: existing.id, roleTransfers };
    }

    const pendingCandidates = await tx
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(
        and(
          data.pendingIntegrationId
            ? eq(platform_integrations.id, data.pendingIntegrationId)
            : undefined,
          ownerCondition(owner),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          effectiveAppTypeCondition(data.githubAppType),
          eq(platform_integrations.integration_status, INTEGRATION_STATUS.PENDING),
          isNull(platform_integrations.platform_installation_id),
          data.pendingIntegrationId
            ? undefined
            : eq(platform_integrations.platform_account_id, data.platformAccountId)
        )
      )
      .limit(2)
      .for('update');
    const pending = pendingCandidates.length === 1 ? pendingCandidates[0] : undefined;
    const [created] = pending
      ? await tx
          .update(platform_integrations)
          .set({
            ...values,
            platform_installation_id: data.platformInstallationId,
            github_app_type: data.githubAppType,
            github_disconnected_at: null,
            ...(sharedConnectionAdmissionUpdateValue
              ? { metadata: sharedConnectionAdmissionUpdateValue }
              : {}),
          })
          .where(eq(platform_integrations.id, pending.id))
          .returning({ id: platform_integrations.id })
      : await tx
          .insert(platform_integrations)
          .values({
            ...values,
            owned_by_user_id: owner.type === 'user' ? owner.id : null,
            owned_by_organization_id: owner.type === 'org' ? owner.id : null,
            platform: PLATFORM.GITHUB,
            integration_type: 'app',
            platform_installation_id: data.platformInstallationId,
            github_app_type: data.githubAppType,
            ...(sharedConnectionAdmissionMetadata
              ? { metadata: sharedConnectionAdmissionMetadata }
              : {}),
          })
          .returning({ id: platform_integrations.id });
    if (!created) return { ok: false, reason: 'installation_unavailable' };
    return { ok: true, integrationId: created.id, roleTransfers };
  };

  try {
    if (transaction) return await execute(transaction);
    const committed = await db.transaction(execute);
    if (!committed.ok) return committed;
    logGitHubWorkflowRoleTransfers(committed.roleTransfers);
    return { ok: true, integrationId: committed.integrationId };
  } catch (error) {
    const code = getPostgresErrorCode(error);
    if (code !== null && RETRYABLE_TRANSACTION_SQLSTATES.has(code)) {
      return { ok: false, reason: 'retryable_conflict' };
    }
    throw error;
  }
}

export async function disconnectGitHubInstallation(
  owner: Owner,
  integrationId: string
): Promise<void> {
  const cancelledReviews = await db.transaction(async tx => {
    const [integration] = await tx
      .select({
        installationId: platform_integrations.platform_installation_id,
        appType: platform_integrations.github_app_type,
        canonicalId: platform_integrations.github_installation_id,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, integrationId),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          ownerCondition(owner)
        )
      )
      .limit(1);
    if (!integration?.installationId) throw new Error('GitHub connection not found');
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${integration.appType ?? 'standard'}:${integration.installationId}`}))`
    );
    const disconnected = await tx
      .update(platform_integrations)
      .set({
        github_disconnected_at: new Date().toISOString(),
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_by: 'local_disconnect',
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(platform_integrations.id, integrationId),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          ownerCondition(owner)
        )
      )
      .returning({ id: platform_integrations.id });
    if (disconnected.length !== 1) throw new Error('GitHub connection not found');
    await fenceInstallationWorkGrants(tx, [integrationId]);
    await retireInstallationBotGrants(tx, [integrationId]);
    // Terminalize this association's own active review work as part of the
    // same disconnect: otherwise a queued/running review keeps its dispatch
    // reservation and never reaches a terminal status, leaving it (and the
    // reservation) permanently stuck once the association is gone.
    const cancelled = await cancelActiveCodeReviewsForIntegration(
      { owner, platform: PLATFORM.GITHUB, integrationId },
      tx
    );
    return cancelled;
  });
  // Settle only after this transaction has committed — see the
  // settleCancelledReviews doc comment for why.
  await settleCancelledReviews(cancelledReviews, 'user_cancelled');
}

/** Raised when the installation row is already gone inside the uninstall transaction (e.g. a concurrent uninstall or webhook won the race). */
export class GitHubAppInstallationNotFoundError extends Error {
  constructor(message = 'GitHub connection not found') {
    super(message);
    this.name = 'GitHubAppInstallationNotFoundError';
  }
}

export async function uninstallExclusiveGitHubInstallation(input: {
  owner: Owner;
  integrationId: string;
  deleteUpstream: (installationId: string, appType: 'standard' | 'lite') => Promise<void>;
}): Promise<void> {
  const cancelledReviews = await db.transaction(async tx => {
    const [identity] = await tx
      .select({
        installationId: platform_integrations.platform_installation_id,
        appType: platform_integrations.github_app_type,
        role: platform_integrations.github_connection_role,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          ownerCondition(input.owner)
        )
      )
      .limit(1);
    if (!identity?.installationId) throw new GitHubAppInstallationNotFoundError();
    if (identity.role !== 'workflow')
      throw new Error('GitHub installation must be disconnected locally');
    // Refused before any local write, so a fixture app installation keeps its association too.
    assertGitHubInstallationDeletable(identity.installationId);
    const appType = identity.appType ?? 'standard';
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${appType}:${identity.installationId}`}))`
    );
    const [lockedTarget] = await tx
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          ownerCondition(input.owner)
        )
      )
      .for('update');
    if (!lockedTarget) throw new GitHubAppInstallationNotFoundError();
    // Legacy associations can be unbound, so lock and check siblings by upstream identity.
    await tx
      .select({ id: github_app_installations.id })
      .from(github_app_installations)
      .where(
        and(
          eq(github_app_installations.installation_id, identity.installationId),
          eq(github_app_installations.github_app_type, appType)
        )
      )
      .for('update');
    const otherConnectedAssociations = await tx
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          eq(platform_integrations.platform_installation_id, identity.installationId),
          effectiveAppTypeCondition(appType),
          isNull(platform_integrations.github_disconnected_at),
          ne(platform_integrations.id, input.integrationId)
        )
      )
      .for('update');
    if (otherConnectedAssociations.length > 0) {
      throw new Error('GitHub installation must be disconnected locally');
    }

    // Terminalize this association's own active review work before it is
    // deleted below: the FK is ON DELETE SET NULL, not cascade, so without
    // this a still-queued/running review would just lose its integration
    // reference and never reach a terminal status.
    const cancelled = await cancelActiveCodeReviewsForIntegration(
      { owner: input.owner, platform: PLATFORM.GITHUB, integrationId: input.integrationId },
      tx
    );

    await input.deleteUpstream(identity.installationId, appType);
    await observeGitHubInstallationLifecycle(
      { installationId: identity.installationId, appType, state: 'deleted' },
      tx
    );
    await tx.delete(platform_integrations).where(eq(platform_integrations.id, input.integrationId));
    await retireInstallationBotGrants(tx, [input.integrationId]);
    return cancelled;
  });
  // Settle only after this transaction has committed — see the
  // settleCancelledReviews doc comment for why.
  await settleCancelledReviews(cancelledReviews, 'user_cancelled');
}

export async function observeGitHubInstallationLifecycle(
  input: {
    installationId: string;
    appType: 'standard' | 'lite';
    state: 'active' | 'suspended' | 'deleted';
    suspendedAt?: string | null;
    accountId?: string;
    accountLogin?: string;
    accountType?: 'Organization' | 'User';
    permissions?: IntegrationPermissions | null;
    scopes?: string[];
    repositoryAccess?: string;
    recoverLegacyProviderSuspensions?: boolean;
  },
  transaction?: DbTransaction
) {
  const now = new Date().toISOString();
  const execute = async (tx: DbTransaction) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${input.appType}:${input.installationId}`}))`
    );
    const [existing] = await tx
      .select({ id: github_app_installations.id, state: github_app_installations.lifecycle_state })
      .from(github_app_installations)
      .where(
        and(
          eq(github_app_installations.github_app_type, input.appType),
          eq(github_app_installations.installation_id, input.installationId)
        )
      )
      .for('update');
    if (existing?.state === 'deleted' && input.state !== 'deleted') return;
    const [canonical] = await tx
      .insert(github_app_installations)
      .values({
        github_app_type: input.appType,
        installation_id: input.installationId,
        account_id: input.accountId,
        account_login: input.accountLogin,
        account_type: input.accountType,
        permissions: input.permissions,
        scopes: input.scopes,
        repository_access: input.repositoryAccess,
        lifecycle_state: input.state,
        suspended_at: input.suspendedAt ?? null,
        deleted_at: input.state === 'deleted' ? now : null,
        observed_at: now,
      })
      .onConflictDoUpdate({
        target: [
          github_app_installations.github_app_type,
          github_app_installations.installation_id,
        ],
        set: {
          account_id: input.accountId ?? sql`${github_app_installations.account_id}`,
          account_login: input.accountLogin ?? sql`${github_app_installations.account_login}`,
          account_type: input.accountType ?? sql`${github_app_installations.account_type}`,
          permissions: input.permissions ?? sql`${github_app_installations.permissions}`,
          scopes: input.scopes ?? sql`${github_app_installations.scopes}`,
          repository_access:
            input.repositoryAccess ?? sql`${github_app_installations.repository_access}`,
          lifecycle_state: input.state,
          suspended_at: input.suspendedAt ?? null,
          deleted_at: input.state === 'deleted' ? now : null,
          observed_at: now,
          revision: sql`${github_app_installations.revision} + 1`,
          updated_at: now,
        },
      })
      .returning({ id: github_app_installations.id });
    if (!canonical) throw new Error('Canonical GitHub installation lifecycle update failed');
    const associationCondition = or(
      eq(platform_integrations.github_installation_id, canonical.id),
      and(
        isNull(platform_integrations.github_installation_id),
        eq(platform_integrations.platform_installation_id, input.installationId),
        effectiveAppTypeCondition(input.appType)
      )
    );
    if (input.state !== 'active') {
      const suspended = await tx
        .update(platform_integrations)
        .set({
          integration_status: INTEGRATION_STATUS.SUSPENDED,
          suspended_at: now,
          suspended_by: `github_${input.state}`,
          updated_at: now,
        })
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            associationCondition,
            isNull(platform_integrations.github_disconnected_at)
          )
        )
        .returning({ id: platform_integrations.id });
      const suspendedIds = suspended.map(({ id }) => id);
      await fenceInstallationWorkGrants(tx, suspendedIds);
      await retireInstallationBotGrants(tx, suspendedIds);
    } else {
      const suspensionRecoveryCondition =
        input.recoverLegacyProviderSuspensions === true
          ? and(
              eq(platform_integrations.integration_status, INTEGRATION_STATUS.SUSPENDED),
              or(
                isNull(platform_integrations.suspended_by),
                notInArray(platform_integrations.suspended_by, [
                  'local_disconnect',
                  'github_deleted',
                ])
              )
            )
          : eq(platform_integrations.suspended_by, 'github_suspended');
      await tx
        .update(platform_integrations)
        .set({
          integration_status: INTEGRATION_STATUS.ACTIVE,
          suspended_at: null,
          suspended_by: null,
          updated_at: now,
        })
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            associationCondition,
            isNull(platform_integrations.github_disconnected_at),
            suspensionRecoveryCondition
          )
        );
    }
  };
  return transaction ? execute(transaction) : db.transaction(execute);
}

export async function updateGitHubInstallationRepositories(input: {
  installationId: string;
  appType: 'standard' | 'lite';
  repositoriesAdded?: PlatformRepository[];
  repositoryIdsRemoved?: number[];
}) {
  const now = new Date().toISOString();
  await db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${input.appType}:${input.installationId}`}))`
    );
    const [canonical] = await tx
      .select()
      .from(github_app_installations)
      .where(
        and(
          eq(github_app_installations.github_app_type, input.appType),
          eq(github_app_installations.installation_id, input.installationId)
        )
      )
      .for('update');
    if (!canonical) {
      const legacy = await tx
        .select({ repositories: platform_integrations.repositories })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            eq(platform_integrations.platform_installation_id, input.installationId),
            effectiveAppTypeCondition(input.appType),
            isNull(platform_integrations.github_disconnected_at)
          )
        )
        .for('update');
      for (const integration of legacy) {
        const repositories = mergeRepositoryCache(
          integration.repositories,
          input.repositoriesAdded,
          input.repositoryIdsRemoved
        );
        await tx
          .update(platform_integrations)
          .set({ repositories, repositories_synced_at: now, updated_at: now })
          .where(
            and(
              eq(platform_integrations.platform, PLATFORM.GITHUB),
              eq(platform_integrations.platform_installation_id, input.installationId),
              effectiveAppTypeCondition(input.appType),
              isNull(platform_integrations.github_installation_id),
              isNull(platform_integrations.github_disconnected_at)
            )
          );
      }
      return;
    }
    const repositories = mergeRepositoryCache(
      canonical.repositories,
      input.repositoriesAdded,
      input.repositoryIdsRemoved
    );
    await tx
      .update(github_app_installations)
      .set({
        repositories,
        repositories_synced_at: now,
        observed_at: now,
        revision: sql`${github_app_installations.revision} + 1`,
        updated_at: now,
      })
      .where(eq(github_app_installations.id, canonical.id));
    const affected = await tx
      .update(platform_integrations)
      .set({ repositories, repositories_synced_at: now, updated_at: now })
      .where(
        and(
          eq(platform_integrations.github_installation_id, canonical.id),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          isNull(platform_integrations.github_disconnected_at)
        )
      )
      .returning({ id: platform_integrations.id });
    if (input.repositoryIdsRemoved?.length) {
      await fenceInstallationWorkGrants(
        tx,
        affected.map(row => row.id),
        input.repositoryIdsRemoved.map(String)
      );
    }
    await tx
      .update(platform_integrations)
      .set({ repositories, repositories_synced_at: now, updated_at: now })
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          eq(platform_integrations.platform_installation_id, input.installationId),
          effectiveAppTypeCondition(input.appType),
          isNull(platform_integrations.github_installation_id),
          isNull(platform_integrations.github_disconnected_at)
        )
      );
  });
}

/**
 * Updates cached repository names for an existing repository ID on a GitHub installation.
 * Only rewrites an entry already present in the cached snapshot so a rename webhook can never
 * grant access to an unselected repository.
 */
export async function renameGitHubInstallationRepository(input: {
  installationId: string;
  appType: 'standard' | 'lite';
  repository: {
    id: number;
    name: string;
    full_name: string;
    private?: boolean;
  };
}): Promise<boolean> {
  const now = new Date().toISOString();
  return db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${input.appType}:${input.installationId}`}))`
    );
    const [canonical] = await tx
      .select()
      .from(github_app_installations)
      .where(
        and(
          eq(github_app_installations.github_app_type, input.appType),
          eq(github_app_installations.installation_id, input.installationId)
        )
      )
      .for('update');
    if (!canonical) {
      const legacy = await tx
        .select({
          id: platform_integrations.id,
          repositories: platform_integrations.repositories,
        })
        .from(platform_integrations)
        .where(
          and(
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            eq(platform_integrations.platform_installation_id, input.installationId),
            effectiveAppTypeCondition(input.appType),
            isNull(platform_integrations.github_installation_id),
            isNull(platform_integrations.github_disconnected_at)
          )
        )
        .for('update');
      let anyChanged = false;
      for (const integration of legacy) {
        const next = renameRepositoryInCache(integration.repositories, input.repository);
        if (!next.changed) continue;
        anyChanged = true;
        await tx
          .update(platform_integrations)
          .set({ repositories: next.repositories, repositories_synced_at: now, updated_at: now })
          .where(eq(platform_integrations.id, integration.id));
      }
      return anyChanged;
    }

    const canonicalNext = renameRepositoryInCache(canonical.repositories, input.repository);
    let anyChanged = canonicalNext.changed;

    if (canonicalNext.changed) {
      await tx
        .update(github_app_installations)
        .set({
          repositories: canonicalNext.repositories,
          repositories_synced_at: now,
          observed_at: now,
          revision: sql`${github_app_installations.revision} + 1`,
          updated_at: now,
        })
        .where(eq(github_app_installations.id, canonical.id));
    }

    // Update each connected association cache independently so associations still carrying a
    // populated cache are renamed even when `canonical.repositories` is null or already updated.
    const associations = await tx
      .select({
        id: platform_integrations.id,
        repositories: platform_integrations.repositories,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          isNull(platform_integrations.github_disconnected_at),
          or(
            eq(platform_integrations.github_installation_id, canonical.id),
            and(
              isNull(platform_integrations.github_installation_id),
              eq(platform_integrations.platform_installation_id, input.installationId),
              effectiveAppTypeCondition(input.appType)
            )
          )
        )
      )
      .for('update');

    for (const integration of associations) {
      const associationNext = renameRepositoryInCache(integration.repositories, input.repository);
      if (!associationNext.changed) continue;
      anyChanged = true;
      await tx
        .update(platform_integrations)
        .set({
          repositories: associationNext.repositories,
          repositories_synced_at: now,
          updated_at: now,
        })
        .where(eq(platform_integrations.id, integration.id));
    }

    return anyChanged;
  });
}

export async function updateGitHubInstallationAccountIdentity(input: {
  installationId: string;
  appType: 'standard' | 'lite';
  accountId: string;
  accountLogin: string;
}) {
  const now = new Date().toISOString();
  await db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${input.appType}:${input.installationId}`}))`
    );
    const [canonical] = await tx
      .select({ id: github_app_installations.id })
      .from(github_app_installations)
      .where(
        and(
          eq(github_app_installations.github_app_type, input.appType),
          eq(github_app_installations.installation_id, input.installationId)
        )
      )
      .for('update');
    if (!canonical) return;
    await tx
      .update(github_app_installations)
      .set({
        account_id: input.accountId,
        account_login: input.accountLogin,
        observed_at: now,
        revision: sql`${github_app_installations.revision} + 1`,
        updated_at: now,
      })
      .where(eq(github_app_installations.id, canonical.id));
    await tx
      .update(platform_integrations)
      .set({
        platform_account_id: input.accountId,
        platform_account_login: input.accountLogin,
        updated_at: now,
      })
      .where(
        and(
          eq(platform_integrations.github_installation_id, canonical.id),
          isNull(platform_integrations.github_disconnected_at)
        )
      );
  });
}

export async function isSharedGitHubInstallation(
  installationId: string,
  appType: 'standard' | 'lite'
): Promise<boolean> {
  const associations = await db
    .select({ role: platform_integrations.github_connection_role })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        effectiveAppTypeCondition(appType),
        eq(platform_integrations.platform_installation_id, installationId)
      )
    )
    .limit(2);
  return associations.length > 1 || associations[0]?.role === 'agent_only';
}

export async function canUninstallGitHubInstallation(
  integration: typeof platform_integrations.$inferSelect
): Promise<boolean> {
  if (integration.github_connection_role !== 'workflow' || !integration.platform_installation_id)
    return false;
  const [other] = await db
    .select({ id: platform_integrations.id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.platform_installation_id, integration.platform_installation_id),
        effectiveAppTypeCondition(integration.github_app_type ?? 'standard'),
        ne(platform_integrations.id, integration.id),
        isNull(platform_integrations.github_disconnected_at)
      )
    )
    .limit(1);
  return !other;
}

export async function materializeGitHubInstallationIdentity(input: {
  installationId: string;
  appType: 'standard' | 'lite';
}): Promise<void> {
  await db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${input.appType}:${input.installationId}`}))`
    );
    await tx
      .insert(github_app_installations)
      .values({ github_app_type: input.appType, installation_id: input.installationId })
      .onConflictDoNothing({
        target: [
          github_app_installations.github_app_type,
          github_app_installations.installation_id,
        ],
      });
  });
}

export async function getGitHubInstallationDeliveryStatus(input: {
  installationId: string;
  appType: 'standard' | 'lite';
  deliveryId: string;
}): Promise<'completed' | 'processing' | 'not_completed' | 'missing_canonical'> {
  const [installation] = await db
    .select({ id: github_app_installations.id })
    .from(github_app_installations)
    .where(
      and(
        eq(github_app_installations.github_app_type, input.appType),
        eq(github_app_installations.installation_id, input.installationId)
      )
    )
    .limit(1);
  if (!installation) return 'missing_canonical';
  const [receipt] = await db
    .select({ status: github_installation_webhook_receipts.status })
    .from(github_installation_webhook_receipts)
    .where(
      and(
        eq(github_installation_webhook_receipts.github_installation_id, installation.id),
        eq(github_installation_webhook_receipts.delivery_id, input.deliveryId)
      )
    )
    .limit(1);
  if (!receipt) return 'not_completed';
  return receipt.status === 'completed' ? 'completed' : 'processing';
}

export type GitHubInstallationDeliveryClaim =
  | { status: 'claimed'; githubInstallationId: string }
  | { status: 'completed' | 'processing' | 'missing_canonical' };

// A dispatch is bounded by the webhook function timeout (well under 5 minutes), so a
// processing receipt older than this window can only belong to a killed request and
// may be safely reclaimed instead of suppressing GitHub's redelivery forever.
export const GITHUB_INSTALLATION_DELIVERY_STALE_CLAIM_MS = 10 * 60_000;

export async function claimGitHubInstallationDelivery(input: {
  installationId: string;
  appType: 'standard' | 'lite';
  deliveryId: string;
  eventType: string;
}): Promise<GitHubInstallationDeliveryClaim> {
  const [installation] = await db
    .select({ id: github_app_installations.id })
    .from(github_app_installations)
    .where(
      and(
        eq(github_app_installations.github_app_type, input.appType),
        eq(github_app_installations.installation_id, input.installationId)
      )
    )
    .limit(1);
  if (!installation) return { status: 'missing_canonical' };

  const claimed = await db
    .insert(github_installation_webhook_receipts)
    .values({
      github_installation_id: installation.id,
      delivery_id: input.deliveryId,
      event_type: input.eventType,
      status: 'processing',
    })
    .onConflictDoNothing({
      target: [
        github_installation_webhook_receipts.github_installation_id,
        github_installation_webhook_receipts.delivery_id,
      ],
    })
    .returning({ id: github_installation_webhook_receipts.id });
  if (claimed.length === 1) {
    return { status: 'claimed', githubInstallationId: installation.id };
  }

  const [receipt] = await db
    .select({ status: github_installation_webhook_receipts.status })
    .from(github_installation_webhook_receipts)
    .where(
      and(
        eq(github_installation_webhook_receipts.github_installation_id, installation.id),
        eq(github_installation_webhook_receipts.delivery_id, input.deliveryId)
      )
    )
    .limit(1);
  if (!receipt) return { status: 'processing' };
  if (receipt.status === 'completed') return { status: 'completed' };

  // created_at is the claim timestamp: it is set on insert and refreshed on reclaim.
  // The conditional update plus row lock lets exactly one concurrent redelivery win.
  const staleBefore = new Date(
    Date.now() - GITHUB_INSTALLATION_DELIVERY_STALE_CLAIM_MS
  ).toISOString();
  const reclaimed = await db
    .update(github_installation_webhook_receipts)
    .set({ created_at: new Date().toISOString() })
    .where(
      and(
        eq(github_installation_webhook_receipts.github_installation_id, installation.id),
        eq(github_installation_webhook_receipts.delivery_id, input.deliveryId),
        eq(github_installation_webhook_receipts.status, 'processing'),
        lt(github_installation_webhook_receipts.created_at, staleBefore)
      )
    )
    .returning({ id: github_installation_webhook_receipts.id });
  return reclaimed.length === 1
    ? { status: 'claimed', githubInstallationId: installation.id }
    : { status: 'processing' };
}

export async function completeGitHubInstallationDelivery(input: {
  githubInstallationId: string;
  deliveryId: string;
}): Promise<void> {
  await db
    .update(github_installation_webhook_receipts)
    .set({ status: 'completed' })
    .where(
      and(
        eq(github_installation_webhook_receipts.github_installation_id, input.githubInstallationId),
        eq(github_installation_webhook_receipts.delivery_id, input.deliveryId),
        eq(github_installation_webhook_receipts.status, 'processing')
      )
    );
}

export async function releaseGitHubInstallationDelivery(input: {
  githubInstallationId: string;
  deliveryId: string;
}): Promise<void> {
  await db
    .delete(github_installation_webhook_receipts)
    .where(
      and(
        eq(github_installation_webhook_receipts.github_installation_id, input.githubInstallationId),
        eq(github_installation_webhook_receipts.delivery_id, input.deliveryId),
        eq(github_installation_webhook_receipts.status, 'processing')
      )
    );
}

export async function recordCompletedGitHubInstallationDelivery(input: {
  installationId: string;
  appType: 'standard' | 'lite';
  deliveryId: string;
  eventType: string;
}): Promise<void> {
  const [installation] = await db
    .select({ id: github_app_installations.id })
    .from(github_app_installations)
    .where(
      and(
        eq(github_app_installations.github_app_type, input.appType),
        eq(github_app_installations.installation_id, input.installationId)
      )
    )
    .limit(1);
  if (!installation) throw new Error('Canonical GitHub installation not found for delivery');
  await db
    .insert(github_installation_webhook_receipts)
    .values({
      github_installation_id: installation.id,
      delivery_id: input.deliveryId,
      event_type: input.eventType,
      status: 'completed',
    })
    .onConflictDoNothing({
      target: [
        github_installation_webhook_receipts.github_installation_id,
        github_installation_webhook_receipts.delivery_id,
      ],
    });
}

export async function bindGitHubIntegrationToCanonicalInstallation(
  input: {
    integrationId: string;
    installationId: string;
    appType: 'standard' | 'lite';
  },
  transaction?: DbTransaction
) {
  const execute = async (tx: DbTransaction) => {
    await lockGitHubInstallationIdentity(tx, input.appType, input.installationId);
    const [canonical] = await tx
      .select({ id: github_app_installations.id })
      .from(github_app_installations)
      .where(
        and(
          eq(github_app_installations.github_app_type, input.appType),
          eq(github_app_installations.installation_id, input.installationId),
          eq(github_app_installations.lifecycle_state, 'active')
        )
      )
      .for('update');
    if (!canonical) throw new Error('Canonical GitHub installation is not active');
    const bound = await tx
      .update(platform_integrations)
      .set({
        github_installation_id: canonical.id,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(platform_integrations.id, input.integrationId),
          or(
            eq(platform_integrations.github_connection_role, 'workflow'),
            eq(platform_integrations.github_connection_role, 'agent_only')
          ),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          eq(platform_integrations.platform_installation_id, input.installationId),
          effectiveAppTypeCondition(input.appType),
          isNull(platform_integrations.github_disconnected_at)
        )
      )
      .returning({ id: platform_integrations.id });
    if (bound.length !== 1) throw new Error('GitHub integration could not be bound');
  };
  return transaction ? execute(transaction) : db.transaction(execute);
}
