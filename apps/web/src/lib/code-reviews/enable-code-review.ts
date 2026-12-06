import {
  createOrEnableAgentConfigForOwner,
  getAgentConfigForOwner,
  setAgentEnabledForOwner,
  type AgentConfigOwner,
} from '@/lib/agent-config/db/agent-configs';
import { TRPCError } from '@trpc/server';
import { settleFailedCodeReviewWrite } from '@/lib/code-reviews/settle-failed-selection';
import { enrollSelectedGitLabProjects } from '@/lib/integrations/gitlab-service';
import { createDefaultCodeReviewConfig } from './core/default-config';
import type { ReviewWorkGrantConsent } from './work-grant-consent';

/**
 * Enables or disables Code Reviewer for one owner and platform.
 *
 * An owner that has never saved a configuration has no row to update, so the
 * enable must create one with the default configuration. Otherwise the switch
 * reports enabled while nothing is stored, and the next save creates a
 * disabled row.
 *
 * Returns whether the stored enabled state changed, so a caller can skip an
 * audit entry for a repeat toggle.
 */
export async function setCodeReviewEnabled(params: {
  owner: AgentConfigOwner;
  platform: string;
  isEnabled: boolean;
  createdBy: string;
  workGrantConsent?: ReviewWorkGrantConsent;
}): Promise<{ changed: boolean }> {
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
    if (params.platform === 'gitlab' && params.isEnabled) {
      // Settle the reviewer work grants before enrolment replaces the durable forge
      // binding. A failed deferred settlement leaves `runtime_state` matching the
      // previous enable state with no retry record. Restore only the flag under the
      // same fence as an enrolment failure and fail retryably: the forge binding still
      // names the previous revision, so toggling again re-runs settlement and
      // enrolment from the previous state instead of reporting a success that stranded
      // stale work grants.
      try {
        await written.publishDeferredRetirements?.();
      } catch (error) {
        await settleFailedCodeReviewWrite({
          owner: params.owner,
          platform: params.platform,
          previousConfig: written?.predecessor ?? existingConfig,
          writtenConfigRevision: written?.config_revision,
          writtenUpdatedAt: written?.updated_at,
          inserted: false,
          restore: 'is_enabled',
        });
        throw error instanceof TRPCError
          ? error
          : new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Code review could not finish enabling. Try again.',
              cause: error,
            });
      }
      try {
        await enrollSelectedGitLabProjects(params.owner, params.createdBy);
      } catch (error) {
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
        throw error;
      }
    }
    return { changed: existingConfig.is_enabled !== params.isEnabled };
  }

  if (!params.isEnabled) return { changed: false };

  await createOrEnableAgentConfigForOwner({
    owner: params.owner,
    agentType: 'code_review',
    platform: params.platform,
    createdBy: params.createdBy,
    config: createDefaultCodeReviewConfig(),
    workGrantConsent: params.workGrantConsent,
  });
  return { changed: true };
}
