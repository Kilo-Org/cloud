import 'server-only';

import type {
  AgentConfigOwner,
  AgentConfigRow,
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
  syncGitLabWebhooksForIntegration,
  type GitLabWebhookSyncSummary,
} from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import type { SettleFailedCodeReviewWriteInput } from '@/lib/code-reviews/settle-failed-selection';
import { settleGitLabDeferredWorkGrants } from '@/lib/code-reviews/gitlab-deferred-settlement';
import { cleanupSkippedGitLabRepositories } from '@/lib/code-reviews/enable-code-review';
import type { SkippedGitLabRepository } from '@/lib/integrations/platforms/gitlab/forge-grant';
import { repairGitLabForgeGrantEnrollment } from '@/lib/integrations/gitlab-service';

type WrittenCodeReviewConfigRow = Awaited<ReturnType<typeof upsertAgentConfigForOwner>>;

export type { GitLabWebhookSyncSummary };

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
  /**
   * Opt-in partial enrollment for a combined save-and-enable on GitLab. Only
   * the caller's disabled -> enabled transition should set this.
   */
  allowPartialEnable?: boolean;
};

export type GitLabReviewConfigPostWriteResult = {
  skippedRepositories: SkippedGitLabRepository[];
  configRow: AgentConfigRow;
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
): Promise<GitLabReviewConfigPostWriteResult> {
  const { owner, userId, writtenConfigRow } = input;
  const allowPartialEnable =
    input.allowPartialEnable === true &&
    input.platform === PLATFORM.GITLAB &&
    writtenConfigRow.predecessor?.is_enabled !== true;
  let skippedRepositories: SkippedGitLabRepository[] = [];
  const settledRow = await settleGitLabDeferredWorkGrants({
    owner,
    userId,
    platform: input.platform,
    previousConfig: input.previousConfig,
    written: writtenConfigRow,
    enroll: input.enroll,
    failureMessage: 'Code review settings could not finish applying. Try saving again.',
    ...(allowPartialEnable
      ? {
          enrollment: {
            options: {
              partialEnrollment: {
                onSkippedProjects: skipped => {
                  skippedRepositories = [...skipped];
                },
              },
            },
            settlementOptions: skippedProjects => ({
              removeGitLabProjectIds: skippedProjects.map(project => project.projectId),
            }),
          },
        }
      : {}),
  });
  if (skippedRepositories.length > 0) {
    skippedRepositories = await cleanupSkippedGitLabRepositories({
      owner,
      userId,
      agentConfigId: writtenConfigRow.id,
      expectedConfigRevision: writtenConfigRow.config_revision,
      skippedRepositories,
    });
  }
  const shouldRepair =
    input.repairUnchangedEnabledConnection &&
    (input.repairGuard === 'no_enroll' ? !input.enroll : !input.authorizesScope);
  if (shouldRepair && writtenConfigRow.is_enabled) {
    // The write changed no selection, but an enabled connection whose binding
    // the cutover left missing still needs one; the repair never fails the save.
    await repairGitLabForgeGrantEnrollment(owner, userId);
  }
  return { skippedRepositories, configRow: settledRow ?? writtenConfigRow };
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

  const logSuffix = owner.type === 'org' ? ' for organization' : '';
  return syncGitLabWebhooksForIntegration({
    integration,
    userId,
    organizationId: owner.type === 'org' ? owner.id : undefined,
    selectedRepositoryIds: input.selectedRepositoryIds,
    previousRepositoryIds: input.previousRepositoryIds,
    persistConfiguredWebhooks: async updatedWebhooks => {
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
    },
    logLabel,
    logSuffix,
    nonErrorSummaryMessage: 'Unknown error',
  });
}
