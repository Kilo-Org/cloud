import 'server-only';

import {
  addPreEnrolledWorkGrants,
  enrollWorkGrants,
  lockWorkGrantAuthorizer,
  lockWorkGrantIntegration,
  previewWorkGrantAuthorizer,
  previewWorkGrantIntegration,
  reconcileWorkGrants,
  retireUnusedWorkGrants,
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
import {
  repositorySelectionKey,
  resolveRepositorySelection,
} from '@/lib/code-reviews/core/repository-selection';
import { agent_configs, platform_integrations } from '@kilocode/db/schema';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  workGrantRuntimeKeys,
  type WorkGrantRetirement,
} from '@kilocode/db/unattended-work-grants';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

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
export type PreEnrolledWorkGrantsBatch = {
  grants: PreEnrolledWorkGrants;
  claimed: boolean;
};

export async function discardPreEnrolledWorkGrants(
  preEnrolled: PreEnrolledWorkGrants | undefined
): Promise<void> {
  if (preEnrolled?.size) await retireUnusedWorkGrants(preEnrolled, new Set());
}

/** Retires an unclaimed preflight batch without masking the caller's error. */
export async function discardUnclaimedPreEnrolledWorkGrants(
  batch: PreEnrolledWorkGrantsBatch | undefined,
  logMessage = 'Failed to retire unused pre-enrolled work grants:'
): Promise<void> {
  if (!batch || batch.claimed) return;
  batch.claimed = true;
  try {
    await discardPreEnrolledWorkGrants(batch.grants);
  } catch (error) {
    console.error(logMessage, error);
  }
}

function noReviewTarget() {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Select accessible repositories on an active installation before enabling Code Reviewer.',
  });
}

function selection(config: unknown, platform: string): Set<string> | null {
  const resolved = resolveRepositorySelection(config, platform);
  if (!resolved) throw noReviewTarget();
  return resolved.kind === 'all' ? null : resolved.repositoryKeys;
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
    const available = (integration.repositories ?? []).flatMap(repo => {
      if (typeof repo !== 'object' || repo === null) return [];
      const key = repositorySelectionKey(platform, (repo as { id?: unknown }).id);
      return key === null ? [] : [key];
    });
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

/**
 * Validates the enable preconditions that `setCodeReviewEnabled` enforces and
 * pre-enrols the work grants (including the browser-session credential and
 * issuer call) before a combined save-and-enable writes its config. The caller
 * hands the returned grants to the subsequent enable consent so they are reused
 * rather than enrolled twice.
 */
export async function preflightReviewWorkGrantEnable(params: {
  ctx: TRPCContext;
  owner: Owner;
  platform: string;
  config: unknown;
}): Promise<PreEnrolledWorkGrantsBatch | undefined> {
  if (params.platform === 'github') {
    await assertGitHubAutomationCanBeEnabled(params.owner, db, 'code_review');
  }
  const enroll = workGrantEnrollment(
    params.ctx,
    'code-review',
    params.owner.type === 'org' ? params.owner.id : undefined
  );
  if (!enroll) return undefined;
  const next = selection(params.config, params.platform);
  const installations = await reviewInstallations(db, params.owner, params.platform, false);
  const targets = desiredReviewWorkGrants({
    installations,
    platform: params.platform,
    intent: 'enable',
    next,
    before: undefined,
  })
    .filter(root => root.authorize)
    .map(root => root.target);
  await previewWorkGrantAuthorizer(db, params.ctx.user.id);
  const grants = targets.length ? await enrollWorkGrants(enroll, targets) : new Map();
  return { grants, claimed: false };
}

export function reviewWorkGrantConsent(
  ctx: TRPCContext,
  owner: Owner,
  platform: string,
  intent: 'enable' | 'scope',
  initialPreEnrolled?: PreEnrolledWorkGrantsBatch
): ReviewWorkGrantConsent | undefined {
  const enroll = workGrantEnrollment(
    ctx,
    'code-review',
    owner.type === 'org' ? owner.id : undefined
  );
  if (!enroll) return undefined;
  const prepare: NonNullable<ReviewWorkGrantConsent['prepare']> = async input => {
    const initial =
      initialPreEnrolled && !initialPreEnrolled.claimed ? initialPreEnrolled.grants : undefined;
    if (initialPreEnrolled) initialPreEnrolled.claimed = true;
    const preEnrolled: PreEnrolledWorkGrants = new Map(initial ?? []);
    try {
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
          if (
            !(intent === 'scope' && existing?.is_enabled && sameSelection(before ?? null, next))
          ) {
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
        const missing = targets.filter(target => !preEnrolled.has(target));
        if (missing.length) {
          const enrolled = await enrollWorkGrants(enroll, missing);
          for (const [target, grant] of enrolled) preEnrolled.set(target, grant);
        }
      }
      return {
        preEnrolled,
        enroll: async missing => {
          await preflight();
          await addPreEnrolledWorkGrants(enroll, preEnrolled, missing);
        },
      };
    } catch (error) {
      if (initial) {
        try {
          await discardPreEnrolledWorkGrants(preEnrolled);
        } catch (cleanupError) {
          console.error('Failed to retire pre-enrolled review work grants:', cleanupError);
        }
      }
      throw error;
    }
  };
  const consent = (async (tx, preEnrolled) => {
    await lockWorkGrantAuthorizer(tx, ctx.user.id);
    const installations = await reviewInstallations(tx, owner, platform, true);
    return async (row, previous) => {
      if (!row.is_enabled) {
        return row.runtime_state?.[workGrantRuntimeKeys.active]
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
