import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SurveyCredits as SurveyCreditsComponent } from './SurveyCredits';

let SurveyCredits: typeof SurveyCreditsComponent;

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type EligibilityResult = { success: boolean };

const mockIsFeatureFlagEnabled = jest.fn<(flag: string, userId: string) => Promise<boolean>>();
const mockHasUsed1Usd = jest.fn<() => EligibilityResult>();
const mockHasUserRedeemedPromoCategory =
  jest.fn<(userId: string, promoCreditCategory: string) => Promise<boolean>>();

jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isFeatureFlagEnabled: (flag: string, userId: string) => mockIsFeatureFlagEnabled(flag, userId),
}));

jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => ({
  inAppSurveyCreditPromo: {
    credit_category: 'in-app-5usd',
    is_idempotent: true,
    customer_requirement: () => mockHasUsed1Usd(),
    amount_usd: 5,
    description: 'In-app promotional credit',
  },
}));

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  hasUserRedeemedPromoCategory: (userId: string, promoCreditCategory: string) =>
    mockHasUserRedeemedPromoCategory(userId, promoCreditCategory),
}));

beforeAll(async () => {
  ({ SurveyCredits } = await import('./SurveyCredits'));
});

const user = {
  id: 'user/with special chars',
  google_user_email: 'survey+tester@example.com',
  has_validation_novel_card_with_hold: true,
  microdollars_used: 2_000_000,
};

const eligibleProps = { hasPaid: true, user };

beforeEach(() => {
  jest.clearAllMocks();
  mockHasUsed1Usd.mockReturnValue({ success: true });
  mockIsFeatureFlagEnabled.mockResolvedValue(true);
  mockHasUserRedeemedPromoCategory.mockResolvedValue(false);
});

describe('SurveyCredits', () => {
  it('short-circuits ineligible users without feature-flag or credit I/O', async () => {
    mockHasUsed1Usd.mockReturnValue({ success: false });

    const result = await SurveyCredits({
      hasPaid: false,
      user: { ...user, microdollars_used: 0 },
    });

    expect(result).toBeNull();
    expect(mockIsFeatureFlagEnabled).not.toHaveBeenCalled();
    expect(mockHasUserRedeemedPromoCategory).not.toHaveBeenCalled();
  });

  it('starts the feature flag and survey credit query concurrently', async () => {
    let resolveFlag!: (enabled: boolean) => void;
    mockIsFeatureFlagEnabled.mockReturnValue(
      new Promise<boolean>(resolve => {
        resolveFlag = resolve;
      })
    );

    const pending = SurveyCredits(eligibleProps);

    expect(mockIsFeatureFlagEnabled).toHaveBeenCalledWith('show-feedback-form', user.id);
    expect(mockHasUserRedeemedPromoCategory).toHaveBeenCalledWith(user.id, 'in-app-5usd');

    resolveFlag(true);
    const result = await pending;

    expect(result).not.toBeNull();
  });

  it('returns null when the feature flag is disabled', async () => {
    mockIsFeatureFlagEnabled.mockResolvedValue(false);

    const result = await SurveyCredits(eligibleProps);

    expect(result).toBeNull();
  });

  it('returns null when a survey credit transaction already exists', async () => {
    mockHasUserRedeemedPromoCategory.mockResolvedValue(true);

    const result = await SurveyCredits(eligibleProps);

    expect(result).toBeNull();
  });

  it('renders the survey banner without embedding user details or URL fragments', async () => {
    const result = await SurveyCredits(eligibleProps);

    expect(result).not.toBeNull();
    const html = renderToStaticMarkup(createElement(React.Fragment, null, result));
    expect(html).toContain('Get $5 in Free Credits');
    expect(html).toContain('href="https://form.typeform.com/to/Oe82ZZlK"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('#user_id=');
    expect(html).not.toContain('email=');
    expect(html).not.toContain(user.id);
    expect(html).not.toContain(encodeURIComponent(user.id));
    expect(html).not.toContain(user.google_user_email);
    expect(html).not.toContain(encodeURIComponent(user.google_user_email));
  });
});
