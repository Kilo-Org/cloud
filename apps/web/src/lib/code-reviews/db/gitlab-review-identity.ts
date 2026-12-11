import { cloud_agent_code_reviews } from '@kilocode/db/schema';
import { and, eq, isNull, or } from 'drizzle-orm';

export type GitLabLegacyReviewIdentity = {
  platformIntegrationId: string;
  platformProjectId: number | null;
  prUrl: string;
};

export function gitLabReviewInstanceCondition(
  instanceUrl: string | null,
  legacy?: GitLabLegacyReviewIdentity
) {
  const reviews = cloud_agent_code_reviews;
  return or(
    instanceUrl === null ? undefined : eq(reviews.gitlab_instance_url, instanceUrl),
    legacy &&
      and(
        eq(reviews.platform, 'gitlab'),
        eq(reviews.platform_integration_id, legacy.platformIntegrationId),
        legacy.platformProjectId === null
          ? isNull(reviews.platform_project_id)
          : eq(reviews.platform_project_id, legacy.platformProjectId),
        eq(reviews.pr_url, legacy.prUrl),
        isNull(reviews.gitlab_instance_url)
      )
  );
}
