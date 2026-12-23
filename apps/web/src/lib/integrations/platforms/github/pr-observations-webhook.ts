import 'server-only';

import { isDeepStrictEqual } from 'node:util';
import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { github_branch_pull_requests, platform_integrations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeGitUrl } from '@kilocode/worker-utils/normalize-git-url';
import { filterAuthorizedGitHubInstallationIntegrationIds } from '@/lib/integrations/github/runtime-authorization';
import { PLATFORM } from '@/lib/integrations/core/constants';
import type { GitHubAppType } from './app-selector';
import { normalizePrObservationEvent, reducePrObservation } from './pr-observations';

export async function observePrWebhook(input: {
  eventType: string;
  payload: unknown;
  appType: GitHubAppType;
}): Promise<void> {
  const event = normalizePrObservationEvent(input.eventType, input.payload);
  if (!event) return;
  const gitUrl = normalizeGitUrl(`https://github.com/${event.repository}`);
  const prMatch =
    event.kind === 'check'
      ? and(
          eq(github_branch_pull_requests.git_url, gitUrl),
          isNotNull(github_branch_pull_requests.pr_number),
          isNotNull(github_branch_pull_requests.pr_head_sha),
          eq(github_branch_pull_requests.pr_head_sha, event.sha)
        )
      : and(
          eq(github_branch_pull_requests.git_url, gitUrl),
          isNotNull(github_branch_pull_requests.pr_number),
          eq(github_branch_pull_requests.pr_number, event.prNumber)
        );
  const [candidate] = await db
    .select({ git_url: github_branch_pull_requests.git_url })
    .from(github_branch_pull_requests)
    .where(prMatch)
    .limit(1);
  if (!candidate) return;
  const integrations = await db
    .select({
      id: platform_integrations.id,
      owned_by_organization_id: platform_integrations.owned_by_organization_id,
      owned_by_user_id: platform_integrations.owned_by_user_id,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.platform_installation_id, event.installationId),
        input.appType === 'standard'
          ? or(
              eq(platform_integrations.github_app_type, 'standard'),
              isNull(platform_integrations.github_app_type)
            )
          : eq(platform_integrations.github_app_type, input.appType),
        or(
          eq(platform_integrations.repository_access, 'all'),
          and(
            eq(platform_integrations.repository_access, 'selected'),
            sql`jsonb_typeof(${platform_integrations.repositories}) = 'array'`,
            sql`exists (
              select 1
              from jsonb_array_elements(
                case
                  when jsonb_typeof(${platform_integrations.repositories}) = 'array'
                  then ${platform_integrations.repositories}
                  else '[]'::jsonb
                end
              ) as repo
              where repo->>'id' = ${event.repositoryId}
                and lower(repo->>'full_name') = ${event.repository.toLowerCase()}
            )`
          )
        )
      )
    );
  if (integrations.length === 0) return;
  const authorizedIds = new Set(
    await filterAuthorizedGitHubInstallationIntegrationIds(
      event.installationId,
      input.appType,
      integrations.map(integration => integration.id)
    )
  );
  if (authorizedIds.size === 0) return;
  const owners: (
    | { organizationId: string; userId: null }
    | { organizationId: null; userId: string }
  )[] = [];
  const seenOwnerKeys = new Set<string>();
  for (const integration of integrations) {
    if (!authorizedIds.has(integration.id)) continue;
    const organizationId = integration.owned_by_organization_id;
    const userId = integration.owned_by_user_id;
    if ((organizationId !== null) === (userId !== null)) continue;
    if (organizationId !== null) {
      const ownerKey = `organization:${organizationId}`;
      if (seenOwnerKeys.has(ownerKey)) continue;
      seenOwnerKeys.add(ownerKey);
      owners.push({ organizationId, userId: null });
    } else if (userId !== null) {
      const ownerKey = `user:${userId}`;
      if (seenOwnerKeys.has(ownerKey)) continue;
      seenOwnerKeys.add(ownerKey);
      owners.push({ organizationId: null, userId });
    }
  }
  if (owners.length === 0) return;
  const ownerConditions = owners.map(owner =>
    owner.organizationId !== null
      ? and(
          eq(github_branch_pull_requests.owned_by_organization_id, owner.organizationId),
          isNull(github_branch_pull_requests.owned_by_user_id)
        )
      : and(
          eq(github_branch_pull_requests.owned_by_user_id, owner.userId),
          isNull(github_branch_pull_requests.owned_by_organization_id)
        )
  );
  const ownerScope = ownerConditions.length === 1 ? ownerConditions[0] : or(...ownerConditions);
  const target = and(ownerScope, prMatch);
  await db.transaction(async tx => {
    const rows = await tx
      .select({
        owned_by_organization_id: github_branch_pull_requests.owned_by_organization_id,
        owned_by_user_id: github_branch_pull_requests.owned_by_user_id,
        pr_number: github_branch_pull_requests.pr_number,
        pr_head_sha: github_branch_pull_requests.pr_head_sha,
        pr_observations: github_branch_pull_requests.pr_observations,
      })
      .from(github_branch_pull_requests)
      .where(target)
      .orderBy(
        github_branch_pull_requests.owned_by_organization_id,
        github_branch_pull_requests.owned_by_user_id,
        github_branch_pull_requests.pr_number
      )
      .for('update');
    const updates: {
      owned_by_organization_id: string | null;
      owned_by_user_id: string | null;
      pr_number: number;
      pr_observations: unknown;
    }[] = [];
    for (const row of rows) {
      if (row.pr_number === null) continue;
      const observations = reducePrObservation(row.pr_observations, row.pr_head_sha, event);
      if (observations === null || isDeepStrictEqual(row.pr_observations, observations)) continue;
      updates.push({
        owned_by_organization_id: row.owned_by_organization_id,
        owned_by_user_id: row.owned_by_user_id,
        pr_number: row.pr_number,
        pr_observations: observations,
      });
    }
    if (updates.length === 0) return;
    await tx
      .update(github_branch_pull_requests)
      .set({
        pr_observations: sql`updates.pr_observations`,
        updated_at: sql`now()`,
      })
      .from(
        sql`jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) as updates(owned_by_organization_id uuid, owned_by_user_id text, pr_number integer, pr_observations jsonb)`
      )
      .where(
        and(
          eq(github_branch_pull_requests.git_url, gitUrl),
          eq(github_branch_pull_requests.pr_number, sql`updates.pr_number`),
          sql`(
            (
              updates.owned_by_organization_id is not null
              and updates.owned_by_user_id is null
              and ${github_branch_pull_requests.owned_by_organization_id} = updates.owned_by_organization_id
              and ${github_branch_pull_requests.owned_by_user_id} is null
            )
            or (
              updates.owned_by_user_id is not null
              and updates.owned_by_organization_id is null
              and ${github_branch_pull_requests.owned_by_user_id} = updates.owned_by_user_id
              and ${github_branch_pull_requests.owned_by_organization_id} is null
            )
          )`
        )
      );
  });
}
