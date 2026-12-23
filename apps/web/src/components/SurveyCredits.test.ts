import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SurveyCredits as SurveyCreditsComponent } from './SurveyCredits';

let SurveyCredits: typeof SurveyCreditsComponent;

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type EligibilityResult = { success: boolean };
type SurveyCreditRow = { id: string };

const mockIsFeatureFlagEnabled = jest.fn<(flag: string, userId: string) => Promise<boolean>>();
const mockHasUsed1Usd = jest.fn<() => EligibilityResult>();
const mockSelect = jest.fn<() => unknown>();
const mockLimit = jest.fn<() => Promise<SurveyCreditRow[]>>();

jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isFeatureFlagEnabled: (flag: string, userId: string) => mockIsFeatureFlagEnabled(flag, userId),
}));

jest.mock('@kilocode/web-shared/lib/promoCustomerRequirement', () => ({
  has_used1usd_andHoldOrPayment: () => mockHasUsed1Usd(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => mockSelect(),
  },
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
  mockLimit.mockResolvedValue([]);
  const where = jest.fn(() => ({ limit: mockLimit }));
  const from = jest.fn(() => ({ where }));
  mockSelect.mockReturnValue({ from });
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
    expect(mockSelect).not.toHaveBeenCalled();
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
    expect(mockSelect).toHaveBeenCalledTimes(1);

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
    mockLimit.mockResolvedValue([{ id: 'credit-tx' }]);

    const result = await SurveyCredits(eligibleProps);

    expect(result).toBeNull();
  });

  it('renders the survey banner with encoded user details when eligible', async () => {
    const result = await SurveyCredits(eligibleProps);

    expect(result).not.toBeNull();
    const html = renderToStaticMarkup(createElement(React.Fragment, null, result));
    expect(html).toContain('Get $5 in Free Credits');
    expect(html).toContain(
      `https://form.typeform.com/to/Oe82ZZlK#user_id=${encodeURIComponent(user.id)}&amp;email=${encodeURIComponent(user.google_user_email)}`
    );
  });
});
