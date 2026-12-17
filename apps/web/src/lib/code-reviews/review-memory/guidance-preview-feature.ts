import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  isOrganizationFeatureEnabled,
  readOrganizationFeatures,
} from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import type { ReviewMemoryOwner } from './db';

export async function isReviewMemoryGuidancePreviewEnabled(
  owner: ReviewMemoryOwner
): Promise<boolean> {
  return isOrganizationFeatureEnabled(
    await readOrganizationFeatures(db),
    'code_review_memory_preview',
    owner.type === 'org' ? owner.id : null
  );
}
