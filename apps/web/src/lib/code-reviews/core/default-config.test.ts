import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { createDefaultCodeReviewConfig } from './default-config';
import { DEFAULT_CODE_REVIEW_MODEL } from './constants';

describe('createDefaultCodeReviewConfig', () => {
  it('overrides analytics state for analytics-created rows', () => {
    expect(createDefaultCodeReviewConfig({ reviewAnalyticsEnabled: true })).toMatchObject({
      review_analytics_enabled: true,
    });
  });

  it('uses the canonical default model and includes all canonical defaults', () => {
    const config = createDefaultCodeReviewConfig();
    expect(DEFAULT_CODE_REVIEW_MODEL).toBe(PRIMARY_DEFAULT_MODEL);
    expect(config.model_slug).toBe(PRIMARY_DEFAULT_MODEL);
    expect(config.review_analytics_enabled).toBe(false);
    expect(config.review_guideline_source_repositories).toEqual([]);
  });
});
