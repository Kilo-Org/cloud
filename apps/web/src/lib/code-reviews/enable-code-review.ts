import {
  createOrEnableAgentConfigForOwner,
  getAgentConfigForOwner,
  setAgentEnabledForOwner,
  type AgentConfigOwner,
} from '@/lib/agent-config/db/agent-configs';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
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
      { deferRetirements: params.platform === 'gitlab' }
    );
    if (params.platform === 'gitlab' && params.isEnabled) {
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
      try {
        await written.publishDeferredRetirements?.();
      } catch (error) {
        logExceptInTest('[enableCodeReview] Deferred retirement publish failed after commit', {
          error: error instanceof Error ? error.message : String(error),
        });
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
