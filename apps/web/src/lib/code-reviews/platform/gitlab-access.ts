import {
  cloud_agent_code_reviews,
  type CloudAgentCodeReview,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, sql } from 'drizzle-orm';
import { gitLabReviewInstanceCondition } from '../db/gitlab-review-identity';
import {
  buildGitLabMergeRequestUrl,
  DEFAULT_GITLAB_INSTANCE_URL,
  normalizeGitLabInstanceUrl,
} from '@/lib/integrations/platforms/gitlab/instance-url';

import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import {
  getValidGitLabProjectAccessToken,
  getValidGitLabToken,
} from '@/lib/integrations/gitlab-service';

export function gitLabReviewInstanceMatches(
  integration: PlatformIntegration,
  expectedInstanceUrl: string | null | undefined
): boolean {
  return (
    !!expectedInstanceUrl &&
    normalizeGitLabInstanceUrl(getGitLabInstanceUrl(integration)) === expectedInstanceUrl
  );
}

export async function ensureGitLabReviewInstance(
  integration: PlatformIntegration,
  review: Pick<
    CloudAgentCodeReview,
    | 'id'
    | 'gitlab_instance_url'
    | 'pr_url'
    | 'repo_full_name'
    | 'pr_number'
    | 'platform_integration_id'
    | 'platform_project_id'
  >
): Promise<string | null> {
  if (review.platform_integration_id !== integration.id) return null;
  const instanceUrl = normalizeGitLabInstanceUrl(getGitLabInstanceUrl(integration));
  if (review.gitlab_instance_url) {
    return review.gitlab_instance_url === instanceUrl ? instanceUrl : null;
  }
  if (
    review.pr_url !==
    buildGitLabMergeRequestUrl(instanceUrl, review.repo_full_name, review.pr_number)
  )
    return null;

  const [stored] = await db
    .update(cloud_agent_code_reviews)
    .set({
      gitlab_instance_url: instanceUrl,
      updated_at: sql`${cloud_agent_code_reviews.updated_at}`,
    })
    .where(
      and(
        eq(cloud_agent_code_reviews.id, review.id),
        eq(cloud_agent_code_reviews.platform, 'gitlab'),
        eq(cloud_agent_code_reviews.platform_integration_id, integration.id),
        eq(cloud_agent_code_reviews.pr_url, review.pr_url),
        gitLabReviewInstanceCondition(instanceUrl, {
          platformIntegrationId: integration.id,
          platformProjectId: review.platform_project_id,
          prUrl: review.pr_url,
        })
      )
    )
    .returning({ instanceUrl: cloud_agent_code_reviews.gitlab_instance_url });
  return stored?.instanceUrl ?? null;
}

/**
 * Resolves a GitLab access token for a review's project.
 * Uses the exact project credential when a project ID is present.
 */
export async function resolveGitLabAccessToken(
  integration: PlatformIntegration,
  projectId: number | null,
  expectedInstanceUrl?: string | null
): Promise<string> {
  if (!gitLabReviewInstanceMatches(integration, expectedInstanceUrl)) {
    throw new Error('GitLab review instance is unknown or no longer connected');
  }
  let userId: string;
  let organizationId: string | undefined;
  if (integration.owned_by_organization_id) {
    organizationId = integration.owned_by_organization_id;
    const botUserId = await getBotUserId(organizationId, 'code-review');
    if (!botUserId) throw new Error('GitLab organization has no configured acting user');
    userId = botUserId;
  } else if (integration.owned_by_user_id) {
    userId = integration.owned_by_user_id;
  } else {
    throw new Error('GitLab integration has no owner');
  }
  const actor = { userId, ...(organizationId ? { organizationId } : {}) };
  return projectId
    ? await getValidGitLabProjectAccessToken(integration, projectId, actor)
    : await getValidGitLabToken(integration, actor);
}

/**
 * Extracts the GitLab instance URL from an integration's metadata.
 */
export function getGitLabInstanceUrl(integration: PlatformIntegration): string {
  const metadata = integration.metadata;
  if (metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const instanceUrl = (metadata as Record<string, unknown>).gitlab_instance_url;
    if (typeof instanceUrl === 'string' && instanceUrl.length > 0) {
      return instanceUrl;
    }
  }
  return DEFAULT_GITLAB_INSTANCE_URL;
}
