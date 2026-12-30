import {
  createOrEnableAgentConfigForOwner,
  getAgentConfigForOwner,
  setAgentEnabledForOwner,
  type AgentConfigOwner,
  type AgentConfigRow,
} from '@/lib/agent-config/db/agent-configs';
import { TRPCError } from '@trpc/server';
import type { DeferredWorkGrantSettlement } from '@/lib/agent-config/db/agent-configs';
import { CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY } from '@/lib/code-reviews/action-required-shared';
import { settleFailedCodeReviewWrite } from '@/lib/code-reviews/settle-failed-selection';
import { enrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import {
  toGitLabEnrollmentTRPCError,
  type SkippedGitLabRepository,
} from '@/lib/integrations/platforms/gitlab/forge-grant';
import { cleanupManagedGitLabWebhooksForOwner } from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import { createDefaultCodeReviewConfig } from './core/default-config';
import type { ReviewWorkGrantConsent } from './work-grant-consent';

export type { SkippedGitLabRepository };

/**
 * Enables or disables Code Reviewer for one owner and platform.
 *
 * An owner that has never saved a configuration has no row to update, so the
 * enable must create one with the default configuration. Otherwise the switch
 * reports enabled while nothing is stored, and the next save creates a
 * disabled row.
 *
 * Returns whether the stored enabled state changed, so a caller can skip an
 * audit entry for a repeat toggle, plus any GitLab repositories turned off
 * because per-project token setup failed while enabling.
 */
export async function setCodeReviewEnabled(params: {
  owner: AgentConfigOwner;
  platform: string;
  isEnabled: boolean;
  createdBy: string;
  workGrantConsent?: ReviewWorkGrantConsent;
  /**
   * Opt-in partial enrollment for callers that surface `skippedRepositories` to the user.
   * Only applies on a disabled → enabled transition so repeat enable requests never prune
   * repositories without advancing `config_revision` and recording an audit entry.
   */
  allowPartialEnable?: boolean;
}): Promise<{
  changed: boolean;
  skippedRepositories: SkippedGitLabRepository[];
  configRow: AgentConfigRow | null;
}> {
  const existingConfig = await getAgentConfigForOwner(params.owner, 'code_review', params.platform);

  if (existingConfig) {
    const written = await setAgentEnabledForOwner(
      params.owner,
      'code_review',
      params.platform,
      params.isEnabled,
      params.workGrantConsent,
      // Only an enable waits on enrolment; a disable has nothing to enrol, so its settlement
      // runs inline instead of being held for a publish that would never come.
      { deferRetirements: params.platform === 'gitlab' && params.isEnabled }
    );
    const wasEnabled = written.predecessor?.is_enabled ?? existingConfig.is_enabled;
    const allowPartialEnrollment = params.allowPartialEnable === true && !wasEnabled;
    let skippedRepositories: SkippedGitLabRepository[] = [];
    if (params.platform === 'gitlab' && params.isEnabled) {
      // Run the reviewer work-grant settlement inside enrolment's final fenced
      // transaction, so the `runtime_state` swap and outbox retirements commit
      // atomically with the forge binding; publish the retirements only after that
      // commit. When enrolment never reaches its binding write, settle standalone
      // instead. Any failure before the atomic commit leaves the previous enable
      // state, binding and grants in step: restore only the flag and fail retryably,
      // so toggling again re-runs settlement and enrolment from the previous state.
      let settlement: DeferredWorkGrantSettlement = { outcome: 'none', retirements: [] };
      const settleAndThrow = async (error: unknown): Promise<never> => {
        await written.discardPreEnrolledWorkGrants();
        await settleFailedCodeReviewWrite({
          owner: params.owner,
          platform: params.platform,
          previousConfig: written?.predecessor ?? existingConfig,
          writtenConfigRevision: written?.config_revision,
          writtenUpdatedAt: written?.updated_at,
          inserted: false,
          // A failed enable restores only the flag: the rest of the row is this toggle's own
          // write and must not be rolled back with it.
          restore: 'is_enabled',
        });
        throw toGitLabEnrollmentTRPCError(
          error,
          'Code review could not finish enabling. Try again.'
        );
      };
      try {
        await enrollSelectedGitLabProjects(
          params.owner,
          params.createdBy,
          async (tx, skippedProjects = []) => {
            const removeGitLabProjectIds = skippedProjects.map(project => project.projectId);
            settlement = await written.runDeferredSettlement(tx, {
              removeGitLabProjectIds,
            });
            return settlement.outcome !== 'superseded';
          },
          {
            id: written.id,
            configRevision: written.config_revision,
            updatedAt: written.updated_at,
          },
          undefined,
          allowPartialEnrollment
            ? {
                partialEnrollment: {
                  onSkippedProjects: skipped => {
                    skippedRepositories = [...skipped];
                  },
                },
              }
            : undefined
        );
      } catch (error) {
        await settleAndThrow(error);
      }
      if (settlement.outcome === 'none') {
        try {
          settlement = await written.runDeferredSettlement();
        } catch (error) {
          await settleAndThrow(error);
        }
      }
      if (settlement.outcome === 'superseded') {
        await written.discardPreEnrolledWorkGrants();
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Code review settings were changed by a newer save. Reload and try again.',
        });
      }
      await written.publishStagedRetirements(settlement.retirements);
      if (skippedRepositories.length > 0) {
        try {
          const cleanup = await cleanupManagedGitLabWebhooksForOwner({
            owner: params.owner,
            userId: params.createdBy,
            agentConfigId: written.id,
            expectedConfigRevision: written.config_revision,
            projectIds: skippedRepositories.map(repo => repo.projectId),
          });
          if (cleanup.failedProjectIds.length > 0) {
            const failedIds = new Set(cleanup.failedProjectIds);
            skippedRepositories = skippedRepositories.map(repo =>
              failedIds.has(repo.projectId) ? { ...repo, webhookCleanupFailed: true } : repo
            );
          }
        } catch {
          skippedRepositories = skippedRepositories.map(repo => ({
            ...repo,
            webhookCleanupFailed: true,
          }));
        }
      }
    }
    let configRow: AgentConfigRow = written;
    if (params.platform === 'gitlab' && params.isEnabled && written.runtime_state) {
      // The deferred GitLab enable clears the action-required marker inside the
      // settlement transaction, after the row was returned by the update.
      const runtimeState = { ...written.runtime_state };
      delete runtimeState[CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY];
      configRow = { ...written, runtime_state: runtimeState };
    }
    if (skippedRepositories.length > 0) {
      // Partial enrollment prunes the skipped repositories from the stored config.
      configRow =
        (await getAgentConfigForOwner(params.owner, 'code_review', params.platform)) ?? configRow;
    }
    return {
      changed: wasEnabled !== params.isEnabled,
      skippedRepositories,
      configRow,
    };
  }

  if (!params.isEnabled) {
    return { changed: false, skippedRepositories: [], configRow: null };
  }

  await createOrEnableAgentConfigForOwner({
    owner: params.owner,
    agentType: 'code_review',
    platform: params.platform,
    createdBy: params.createdBy,
    config: createDefaultCodeReviewConfig(),
    workGrantConsent: params.workGrantConsent,
  });
  return {
    changed: true,
    skippedRepositories: [],
    configRow: await getAgentConfigForOwner(params.owner, 'code_review', params.platform),
  };
}
