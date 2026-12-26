import 'server-only';

import { TRPCError } from '@trpc/server';
import type {
  AgentConfigOwner,
  DeferredWorkGrantSettlement,
  upsertAgentConfigForOwner,
} from '@/lib/agent-config/db/agent-configs';
import {
  getIntegrationForOrganization,
  getIntegrationForOwner,
  updateIntegrationMetadataForOwner,
} from '@/lib/integrations/db/platform-integrations';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { mutateGitLabMetadata } from '@/lib/integrations/platforms/gitlab/metadata-mutation';
import {
  parseGitLabWebhookMetadata,
  syncWebhooksForRepositories,
} from '@/lib/integrations/platforms/gitlab/webhook-sync';
import {
  settleFailedCodeReviewWrite,
  type SettleFailedCodeReviewWriteInput,
} from '@/lib/code-reviews/settle-failed-selection';
import { toGitLabEnrollmentTRPCError } from '@/lib/integrations/platforms/gitlab/forge-grant';
import {
  enrollSelectedGitLabProjects,
  getValidGitLabToken,
  repairGitLabForgeGrantEnrollment,
} from '@/lib/integrations/gitlab-service';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

type WrittenCodeReviewConfigRow = Awaited<ReturnType<typeof upsertAgentConfigForOwner>>;

export type GitLabWebhookSyncSummary = {
  created: number;
  updated: number;
  deleted: number;
  errors: Array<{
    projectId: number;
    error: string;
    operation: 'create' | 'update' | 'delete' | 'sync';
  }>;
};

export type GitLabReviewConfigPostWriteInput = {
  owner: AgentConfigOwner;
  userId: string;
  platform: string;
  previousConfig: SettleFailedCodeReviewWriteInput['previousConfig'];
  writtenConfigRow: WrittenCodeReviewConfigRow;
  /** Whether this request should enroll the selected projects before settling. */
  enroll: boolean;
  /** Repair an unchanged enabled connection whose forge binding is missing. */
  repairUnchangedEnabledConnection: boolean;
  authorizesScope: boolean;
  /**
   * Whether repair is gated on the request not authorizing scope (personal
   * routers) or on enrolment not running (organization patch).
   */
  repairGuard?: 'no_scope' | 'no_enroll';
};

/**
 * Settles the reviewer work-grant state for a written GitLab review config:
 * enroll (optionally), run deferred settlement, roll back under the write fence
 * on failure, surface a superseded write as a conflict, publish staged
 * retirements, and repair a missing binding when the request did not authorize
 * scope.
 */
export async function settleGitLabReviewConfigWrite(
  input: GitLabReviewConfigPostWriteInput
): Promise<void> {
  const { owner, userId, platform, previousConfig, writtenConfigRow } = input;
  // Run the reviewer work-grant settlement inside enrolment's final fenced
  // transaction, so the `runtime_state` swap and outbox retirements commit
  // atomically with the forge binding; publish the retirements only after that
  // commit. When enrolment never runs or never reaches its binding write, settle
  // standalone instead. Any failure before the atomic commit leaves the previous
  // config, binding and grants in step: roll this write back under its fence and
  // fail retryably — a repeat save of a half-settled selection would
  // short-circuit consent and never recompute it.
  let settlement: DeferredWorkGrantSettlement = { outcome: 'none', retirements: [] };
  const settleAndThrow = async (error: unknown): Promise<never> => {
    await writtenConfigRow.discardPreEnrolledWorkGrants();
    await settleFailedCodeReviewWrite({
      owner,
      platform,
      previousConfig: writtenConfigRow.predecessor ?? previousConfig,
      writtenConfigRevision: writtenConfigRow.config_revision,
      writtenUpdatedAt: writtenConfigRow.updated_at,
      inserted: writtenConfigRow.inserted ?? false,
    });
    throw toGitLabEnrollmentTRPCError(
      error,
      'Code review settings could not finish applying. Try saving again.'
    );
  };
  if (input.enroll) {
    try {
      await enrollSelectedGitLabProjects(
        owner,
        userId,
        async tx => {
          settlement = await writtenConfigRow.runDeferredSettlement(tx);
          return settlement.outcome !== 'superseded';
        },
        {
          id: writtenConfigRow.id,
          configRevision: writtenConfigRow.config_revision,
          updatedAt: writtenConfigRow.updated_at,
        }
      );
    } catch (error) {
      await settleAndThrow(error);
    }
  }
  if (settlement.outcome === 'none') {
    try {
      settlement = await writtenConfigRow.runDeferredSettlement();
    } catch (error) {
      await settleAndThrow(error);
    }
  }
  if (settlement.outcome === 'superseded') {
    await writtenConfigRow.discardPreEnrolledWorkGrants();
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Code review settings were changed by a newer save. Reload and try again.',
    });
  }
  await writtenConfigRow.publishStagedRetirements(settlement.retirements);
  const shouldRepair =
    input.repairUnchangedEnabledConnection &&
    (input.repairGuard === 'no_enroll' ? !input.enroll : !input.authorizesScope);
  if (shouldRepair && writtenConfigRow.is_enabled) {
    // The write changed no selection, but an enabled connection whose binding
    // the cutover left missing still needs one; the repair never fails the save.
    await repairGitLabForgeGrantEnrollment(owner, userId);
  }
}

export type GitLabReviewWebhookSyncInput = {
  owner: AgentConfigOwner;
  userId: string;
  /** Mutation-specific gate; when false no integration work happens. */
  shouldSync: boolean;
  selectedRepositoryIds: Array<number | string>;
  previousRepositoryIds: Array<number | string>;
  logLabel: string;
};

/**
 * Best-effort GitLab webhook synchronization after a review config write. Sync
 * failures are logged and summarized instead of failing the config write.
 */
export async function synchronizeGitLabReviewWebhooks(
  input: GitLabReviewWebhookSyncInput
): Promise<GitLabWebhookSyncSummary | null> {
  if (!input.shouldSync) return null;

  const { owner, userId, logLabel } = input;
  const integration =
    owner.type === 'org'
      ? await getIntegrationForOrganization(owner.id, PLATFORM.GITLAB)
      : await getIntegrationForOwner(owner, PLATFORM.GITLAB);
  if (!integration) return null;

  const { webhookSecret, instanceUrl, configuredWebhooks } = parseGitLabWebhookMetadata(
    integration.metadata
  );
  if (!webhookSecret) return null;

  const logSuffix = owner.type === 'org' ? ' for organization' : '';

  try {
    const accessToken = await getValidGitLabToken(
      integration,
      owner.type === 'org' ? { userId, organizationId: owner.id } : { userId }
    );

    const selectedRepositoryIds = input.selectedRepositoryIds.filter(
      (repositoryId): repositoryId is number => typeof repositoryId === 'number'
    );
    const previousSelectedRepositoryIds = input.previousRepositoryIds.filter(
      (repositoryId): repositoryId is number => typeof repositoryId === 'number'
    );
    const { result, updatedWebhooks } = await syncWebhooksForRepositories(
      accessToken,
      { secret: webhookSecret, integrationId: integration.id },
      selectedRepositoryIds,
      previousSelectedRepositoryIds,
      configuredWebhooks,
      instanceUrl
    );

    if (owner.type === 'org') {
      // Merge the new webhook configuration, so a writer that changed
      // another metadata key meanwhile keeps its value.
      await mutateGitLabMetadata(integration.id, {
        set: { configured_webhooks: updatedWebhooks },
      });
    } else {
      await updateIntegrationMetadataForOwner(
        owner,
        PLATFORM.GITLAB,
        {
          configured_webhooks: updatedWebhooks,
        },
        integration.id
      );
    }
    const webhookSyncResult: GitLabWebhookSyncSummary = {
      created: result.created.length,
      updated: result.updated.length,
      deleted: result.deleted.length,
      errors: result.errors,
    };

    logExceptInTest(`[${logLabel}] Webhook sync completed${logSuffix}`, webhookSyncResult);
    return webhookSyncResult;
  } catch (webhookError) {
    // Log but don't fail the config save
    logExceptInTest(`[${logLabel}] Webhook sync failed${logSuffix}`, {
      error: webhookError instanceof Error ? webhookError.message : String(webhookError),
    });
    return {
      created: 0,
      updated: 0,
      deleted: 0,
      errors: [
        {
          projectId: 0,
          error: webhookError instanceof Error ? webhookError.message : 'Unknown error',
          operation: 'sync',
        },
      ],
    };
  }
}
