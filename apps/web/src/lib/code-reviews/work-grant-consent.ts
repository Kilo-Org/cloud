import 'server-only';

import {
  lockWorkGrantIntegration,
  reconcileWorkGrants,
  workGrantEnrollment,
} from '@/lib/agent-config/db/unattended-work-grants';
import type { Owner } from '@/lib/integrations/core/types';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import { getBitbucketCodeReviewerReadiness } from '@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache';
import { buildGitLabPlatformRepositoryId } from '@/lib/integrations/platforms/gitlab/instance-url';
import type { agent_configs } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { WorkGrantRetirement } from '@kilocode/db/unattended-work-grants';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

const selectionSchema = z.object({
  repository_selection_mode: z.enum(['all', 'selected']).optional(),
  selected_repository_ids: z.array(z.union([z.number(), z.string()])).optional(),
});
const gitLabMetadataSchema = z.object({ gitlab_instance_url: z.string().optional() });

type AgentConfig = typeof agent_configs.$inferSelect;
type ConsentMutation = (row: AgentConfig, previous?: AgentConfig) => Promise<WorkGrantRetirement[]>;
export type ReviewWorkGrantConsent = (tx: DrizzleTransaction) => Promise<ConsentMutation>;

function noReviewTarget() {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Select accessible repositories on an active installation before enabling Code Reviewer.',
  });
}

function selection(config: unknown, platform: string) {
  const parsed = selectionSchema.safeParse(config);
  if (!parsed.success) throw noReviewTarget();
  const selected = parsed.data.repository_selection_mode === 'selected';
  if (!selected && platform === 'bitbucket') throw noReviewTarget();
  return selected ? new Set(parsed.data.selected_repository_ids?.map(String)) : null;
}

export function reviewWorkGrantConsent(
  ctx: TRPCContext,
  owner: Owner,
  platform: string
): ReviewWorkGrantConsent | undefined {
  const enroll = workGrantEnrollment(
    ctx,
    'code-review',
    owner.type === 'org' ? owner.id : undefined
  );
  if (!enroll) return undefined;
  return async tx => {
    const selected =
      platform === 'bitbucket' && owner.type === 'org'
        ? await getBitbucketCodeReviewerReadiness(owner.id).then(result =>
            result.ready ? result.integrationId : null
          )
        : (await getIntegrationForOwner(owner, platform, 'active'))?.id;
    const integration = selected
      ? await lockWorkGrantIntegration(tx, selected, owner, platform)
      : null;
    return async (row, previous) => {
      if (!row.is_enabled) {
        return row.runtime_state?.uts_work_grants
          ? reconcileWorkGrants(tx, row.id, 'review-installation:', null)
          : [];
      }
      if (!integration?.repositories?.length) throw noReviewTarget();
      const available = new Set(integration.repositories.map(repo => String(repo.id)));
      if (platform === 'gitlab') {
        if (!integration.repositories_synced_at) throw noReviewTarget();
        const metadata = gitLabMetadataSchema.safeParse(integration.metadata ?? {});
        if (!metadata.success) throw noReviewTarget();
        try {
          for (const id of available) {
            buildGitLabPlatformRepositoryId({
              instanceUrl: metadata.data.gitlab_instance_url,
              projectId: Number(id),
            });
          }
        } catch {
          throw noReviewTarget();
        }
      }
      const next = selection(row.config, platform);
      if (next && (next.size === 0 || [...next].some(id => !available.has(id))))
        throw noReviewTarget();
      const before = previous?.is_enabled ? selection(previous.config, platform) : null;
      const scopeChanged =
        previous?.is_enabled &&
        (before?.size !== next?.size || (before && next && [...before].some(id => !next.has(id))));
      return reconcileWorkGrants(
        tx,
        row.id,
        'review-installation:',
        { target: `review-installation:${integration.id}`, integrationId: integration.id },
        enroll,
        scopeChanged === true
      );
    };
  };
}
