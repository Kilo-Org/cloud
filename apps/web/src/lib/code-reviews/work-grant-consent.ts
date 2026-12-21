import 'server-only';

import {
  addPreEnrolledWorkGrants,
  enrollWorkGrants,
  lockWorkGrantAuthorizer,
  lockWorkGrantIntegration,
  previewWorkGrantAuthorizer,
  previewWorkGrantIntegration,
  reconcileWorkGrants,
  workGrantEnrollment,
  type DesiredWorkGrant,
  type PreEnrolledWorkGrants,
  type WorkGrantTarget,
} from '@/lib/agent-config/db/unattended-work-grants';
import type { Owner } from '@/lib/integrations/core/types';
import { assertGitHubAutomationCanBeEnabled } from '@/lib/integrations/github/sharing-compatibility';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import { ownerCondition } from '@/lib/integrations/db/predicates';
import { getBitbucketCodeReviewerReadiness } from '@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache';
import { buildGitLabPlatformRepositoryId } from '@/lib/integrations/platforms/gitlab/instance-url';
import { agent_configs, platform_integrations } from '@kilocode/db/schema';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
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
export type PreparedReviewWorkGrantConsent = {
  preEnrolled: PreEnrolledWorkGrants;
  enroll: (targets: readonly WorkGrantTarget[]) => Promise<void>;
};
export type ReviewWorkGrantConsent = ((
  tx: DrizzleTransaction,
  preEnrolled?: PreEnrolledWorkGrants
) => Promise<ConsentMutation>) & {
  prepare?: (input: {
    config?: unknown;
    isEnabled?: boolean;
  }) => Promise<PreparedReviewWorkGrantConsent>;
};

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

async function reviewInstallations(
  connection: DrizzleConnection,
  owner: Owner,
  platform: string,
  lock: boolean
) {
  if (platform === 'github') {
    const candidates = await connection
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
      const integration = lock
        ? await lockWorkGrantIntegration(
            connection as DrizzleTransaction,
            id,
            owner,
            platform,
            'code-review'
          )
        : await previewWorkGrantIntegration(connection, id, owner, platform, 'code-review');
      if (integration) installations.push(integration);
    }
    return installations;
  }
  const selected =
    platform === 'bitbucket' && owner.type === 'org'
      ? await getBitbucketCodeReviewerReadiness(owner.id, connection).then(result =>
          result.ready ? result.integrationId : null
        )
      : (await getIntegrationForOwner(owner, platform, 'active', connection))?.id;
  const integration = selected
    ? lock
      ? await lockWorkGrantIntegration(
          connection as DrizzleTransaction,
          selected,
          owner,
          platform,
          'code-review'
        )
      : await previewWorkGrantIntegration(connection, selected, owner, platform, 'code-review')
    : null;
  return integration ? [integration] : [];
}

function sameSelection(before: Set<string> | null, next: Set<string> | null) {
  if (before === next) return true;
  if (!before || !next || before.size !== next.size) return false;
  return [...before].every(id => next.has(id));
}

function desiredReviewWorkGrants(params: {
  installations: Awaited<ReturnType<typeof reviewInstallations>>;
  platform: string;
  intent: 'enable' | 'scope';
  next: Set<string> | null;
  before: Set<string> | null | undefined;
}): DesiredWorkGrant[] {
  const { installations, platform, intent, next, before } = params;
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
  return desired;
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
  const prepare: NonNullable<ReviewWorkGrantConsent['prepare']> = async input => {
    const preEnrolled: PreEnrolledWorkGrants = new Map();
    const preflight = async () => {
      await previewWorkGrantAuthorizer(db, ctx.user.id);
      if (platform === 'github' && input.isEnabled === true) {
        await assertGitHubAutomationCanBeEnabled(owner, db, 'code_review');
      }
    };
    const [existing] = await db
      .select()
      .from(agent_configs)
      .where(
        and(
          owner.type === 'org'
            ? eq(agent_configs.owned_by_organization_id, owner.id)
            : eq(agent_configs.owned_by_user_id, owner.id),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, platform)
        )
      )
      .limit(1);
    const nextEnabled = input.isEnabled ?? existing?.is_enabled ?? false;
    let targets: WorkGrantTarget[] = [];
    if (nextEnabled) {
      try {
        const next = selection(
          input.config !== undefined ? input.config : existing?.config,
          platform
        );
        const before = existing?.is_enabled ? selection(existing.config, platform) : undefined;
        if (!(intent === 'scope' && existing?.is_enabled && sameSelection(before ?? null, next))) {
          const installations = await reviewInstallations(db, owner, platform, false);
          targets = desiredReviewWorkGrants({
            installations,
            platform,
            intent,
            next,
            before,
          })
            .filter(root => root.authorize)
            .map(root => root.target);
        }
      } catch (error) {
        if (!(error instanceof TRPCError)) throw error;
      }
    }
    if (targets.length) {
      await preflight();
      const enrolled = await enrollWorkGrants(enroll, targets);
      for (const [target, grant] of enrolled) preEnrolled.set(target, grant);
    }
    return {
      preEnrolled,
      enroll: async missing => {
        await preflight();
        await addPreEnrolledWorkGrants(enroll, preEnrolled, missing);
      },
    };
  };
  const consent = (async (tx, preEnrolled) => {
    await lockWorkGrantAuthorizer(tx, ctx.user.id);
    const installations = await reviewInstallations(tx, owner, platform, true);
    return async (row, previous) => {
      if (!row.is_enabled) {
        return row.runtime_state?.uts_work_grants
          ? reconcileWorkGrants(tx, row.id, 'review-installation:', [], preEnrolled)
          : [];
      }
      const next = selection(row.config, platform);
      const before = previous?.is_enabled ? selection(previous.config, platform) : undefined;
      if (intent === 'scope' && previous?.is_enabled && sameSelection(before ?? null, next))
        return [];

      const desired = desiredReviewWorkGrants({
        installations,
        platform,
        intent,
        next,
        before,
      });
      return reconcileWorkGrants(
        tx,
        row.id,
        'review-installation:',
        desired,
        preEnrolled ?? enroll
      );
    };
  }) as ReviewWorkGrantConsent;
  consent.prepare = prepare;
  return consent;
}
