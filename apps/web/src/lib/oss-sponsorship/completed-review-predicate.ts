import { cloud_agent_code_reviews } from '@kilocode/db/schema';
import { inArray, isNotNull, sql, type SQL } from 'drizzle-orm';

/**
 * Matches the partial predicate of `idx_cloud_agent_code_reviews_org_completed_at`.
 * Keep the status comparison literal so generic and prepared plans can prove it
 * implies the index predicate.
 */
export function completedOrganizationCodeReviewPredicate(orgIds: string[]): SQL {
  return sql`
    ${inArray(cloud_agent_code_reviews.owned_by_organization_id, orgIds)}
    AND ${isNotNull(cloud_agent_code_reviews.owned_by_organization_id)}
    AND ${cloud_agent_code_reviews.status} = 'completed'
  `;
}
