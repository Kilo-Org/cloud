import { afterEach, describe, expect, test } from '@jest/globals';
import { ai_gateway_config } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { isReviewMemoryGuidancePreviewEnabled } from './guidance-preview-feature';

const enabledOrganizationId = 'aaaaaaaa-1111-4111-8111-111111111111';
const otherOrganizationId = '00000000-0000-4000-8000-000000000002';

describe('isReviewMemoryGuidancePreviewEnabled', () => {
  afterEach(async () => {
    await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  });

  test('is disabled when the gateway configuration does not exist', async () => {
    await expect(
      isReviewMemoryGuidancePreviewEnabled({ type: 'org', id: enabledOrganizationId })
    ).resolves.toBe(false);
    await expect(
      isReviewMemoryGuidancePreviewEnabled({ type: 'user', id: 'user-1' })
    ).resolves.toBe(false);
  });

  test('is enabled only for organizations listed for its own feature', async () => {
    await db.insert(ai_gateway_config).values({
      config: {
        organization_features: {
          code_review_memory_preview: [enabledOrganizationId],
          byok_private_providers: [otherOrganizationId],
        },
      },
    });

    await expect(
      isReviewMemoryGuidancePreviewEnabled({ type: 'org', id: enabledOrganizationId })
    ).resolves.toBe(true);
    await expect(
      isReviewMemoryGuidancePreviewEnabled({ type: 'org', id: enabledOrganizationId.toUpperCase() })
    ).resolves.toBe(true);
    await expect(
      isReviewMemoryGuidancePreviewEnabled({ type: 'org', id: otherOrganizationId })
    ).resolves.toBe(false);
    await expect(
      isReviewMemoryGuidancePreviewEnabled({ type: 'user', id: enabledOrganizationId })
    ).resolves.toBe(false);
  });
});
