import 'server-only';

import {
  lockWorkGrantAuthorizer,
  lockWorkGrantIntegration,
  reconcileWorkGrants,
  workGrantEnrollment,
  type DesiredWorkGrant,
} from '@/lib/agent-config/db/unattended-work-grants';
import type { Owner } from '@/lib/integrations/core/types';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import { ownerCondition } from '@/lib/integrations/db/predicates';
import { getBitbucketCodeReviewerReadiness } from '@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache';
import { buildGitLabPlatformRepositoryId } from '@/lib/integrations/platforms/gitlab/instance-url';
import { platform_integrations, type agent_configs } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { WorkGrantRetirement } from '@kilocode/db/unattended-work-grants';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

const selectionSchema = z.object({
  repository_selection_mode: z.enum(['all', 'selected']).optional(),
  selected_repository_ids: z.array(z.union([z.number(), z.string()])).optional(),
  manually_added_repositories: z.array(z.object({ id: z.number() })).optional(),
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
  if (!selected) return null;
  const ids = new Set(parsed.data.selected_repository_ids?.map(String));
  if (platform === 'gitlab') {
    for (const repo of parsed.data.manually_added_repositories ?? []) ids.add(String(repo.id));
  }
  return ids;
}

async function reviewInstallations(tx: DrizzleTransaction, owner: Owner, platform: string) {
  if (platform === 'github') {
    const candidates = await tx
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(
        and(
          ownerCondition(owner),
          eq(platform_integrations.platform, 'github'),
          eq(platform_integrations.integration_status, 'active')
        )
      )
      .orderBy(platform_integrations.id);
    const installations = [];
    for (const { id } of candidates) {
      const integration = await lockWorkGrantIntegration(tx, id, owner, platform, 'code-review');
      if (integration) installations.push(integration);
    }
    return installations;
  }
  const selected =
    platform === 'bitbucket' && owner.type === 'org'
      ? await getBitbucketCodeReviewerReadiness(owner.id, tx).then(result =>
          result.ready ? result.integrationId : null
        )
      : (await getIntegrationForOwner(owner, platform, 'active', tx))?.id;
  const integration =
    selected && (await lockWorkGrantIntegration(tx, selected, owner, platform, 'code-review'));
  return integration ? [integration] : [];
}

export function reviewWorkGrantConsent(
  ctx: TRPCContext,
  owner: Owner,
  platform: string,
  intent: 'enable' | 'scope'
): ReviewWorkGrantConsent | undefined {
  const enroll = workGrantEnrollment(
    ctx,
    'code-review',
    owner.type === 'org' ? owner.id : undefined
  );
  if (!enroll) return undefined;
  return async tx => {
    await lockWorkGrantAuthorizer(tx, ctx.user.id);
    const installations = await reviewInstallations(tx, owner, platform);
    return async (row, previous) => {
      if (!row.is_enabled) {
        return row.runtime_state?.uts_work_grants
          ? reconcileWorkGrants(tx, row.id, 'review-installation:', [])
          : [];
      }
      const next = selection(row.config, platform);
      const before = previous?.is_enabled ? selection(previous.config, platform) : undefined;
      if (
        intent === 'scope' &&
        previous?.is_enabled &&
        (before === next ||
          (before && next && before.size === next.size && [...before].every(id => next.has(id))))
      )
        return [];

      const desired: DesiredWorkGrant[] = [];
      const covered = new Set<string>();
      for (const integration of installations) {
        const available = integration.repositories?.map(repo => String(repo.id)) ?? [];
        const selected = next ? available.filter(id => next.has(id)) : available;
        if (!selected.length) continue;
        if (platform === 'gitlab') {
          if (!integration.repositories_synced_at) throw noReviewTarget();
          const metadata = gitLabMetadataSchema.safeParse(integration.metadata ?? {});
          if (!metadata.success) throw noReviewTarget();
          try {
            for (const id of selected) {
              buildGitLabPlatformRepositoryId({
                instanceUrl: metadata.data.gitlab_instance_url,
                projectId: Number(id),
              });
            }
          } catch {
            throw noReviewTarget();
          }
        }
        for (const id of selected) covered.add(id);
        desired.push({
          target: `review-installation:${integration.id}`,
          integrationId: integration.id,
          authorize:
            intent === 'enable' ||
            !before ||
            !next ||
            available.some(id => before.has(id) !== next.has(id)),
        });
      }
      if (!desired.length || (next && covered.size !== next.size)) throw noReviewTarget();
      return reconcileWorkGrants(tx, row.id, 'review-installation:', desired, enroll);
    };
  };
}
