import {
  createOrEnableAgentConfigForOwner,
  getAgentConfigForOwner,
  setAgentEnabledForOwner,
  type AgentConfigOwner,
  type AgentConfigRow,
} from '@/lib/agent-config/db/agent-configs';
import type { SkippedGitLabRepository } from '@/lib/integrations/platforms/gitlab/forge-grant';
import { cleanupManagedGitLabWebhooksForOwner } from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import { settleGitLabDeferredWorkGrants } from './gitlab-deferred-settlement';
import { createDefaultCodeReviewConfig } from './core/default-config';
import type { ReviewWorkGrantConsent } from './work-grant-consent';

export type { SkippedGitLabRepository };

/**
 * Deletes managed webhooks for repositories skipped during partial enablement
 * and annotates entries whose webhook could not be cleaned up.
 */
export async function cleanupSkippedGitLabRepositories(params: {
  owner: AgentConfigOwner;
  userId: string;
  agentConfigId: string;
  expectedConfigRevision: number;
  skippedRepositories: SkippedGitLabRepository[];
}): Promise<SkippedGitLabRepository[]> {
  let skippedRepositories = params.skippedRepositories;
  if (skippedRepositories.length === 0) return skippedRepositories;
  try {
    const cleanup = await cleanupManagedGitLabWebhooksForOwner({
      owner: params.owner,
      userId: params.userId,
      agentConfigId: params.agentConfigId,
      expectedConfigRevision: params.expectedConfigRevision,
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
  return skippedRepositories;
}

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
  config: AgentConfigRow | null;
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
    let settledRow: AgentConfigRow | null = null;
    if (params.platform === 'gitlab' && params.isEnabled) {
      settledRow = await settleGitLabDeferredWorkGrants({
        owner: params.owner,
        userId: params.createdBy,
        platform: params.platform,
        previousConfig: existingConfig,
        written,
        enroll: true,
        // A failed enable restores only the flag: the rest of the row is this toggle's own
        // write and must not be rolled back with it.
        restore: 'is_enabled',
        failureMessage: 'Code review could not finish enabling. Try again.',
        enrollment: {
          options: allowPartialEnrollment
            ? {
                partialEnrollment: {
                  onSkippedProjects: skipped => {
                    skippedRepositories = [...skipped];
                  },
                },
              }
            : undefined,
          settlementOptions: skippedProjects => ({
            removeGitLabProjectIds: skippedProjects.map(project => project.projectId),
          }),
        },
      });
      if (skippedRepositories.length > 0) {
        skippedRepositories = await cleanupSkippedGitLabRepositories({
          owner: params.owner,
          userId: params.createdBy,
          agentConfigId: written.id,
          expectedConfigRevision: written.config_revision,
          skippedRepositories,
        });
      }
    }
    return {
      changed: wasEnabled !== params.isEnabled,
      skippedRepositories,
      // Partial-enable pruning edits the row during settlement, so read it back
      // only in that case; otherwise the settlement row is already current.
      config:
        skippedRepositories.length > 0
          ? ((await getAgentConfigForOwner(params.owner, 'code_review', params.platform)) ??
            settledRow ??
            written)
          : (settledRow ?? written),
    };
  }

  if (!params.isEnabled) {
    return { changed: false, skippedRepositories: [], config: null };
  }

  const written = await createOrEnableAgentConfigForOwner({
    owner: params.owner,
    agentType: 'code_review',
    platform: params.platform,
    createdBy: params.createdBy,
    config: createDefaultCodeReviewConfig(),
    workGrantConsent: params.workGrantConsent,
  });
  return { changed: true, skippedRepositories: [], config: written ?? null };
}
