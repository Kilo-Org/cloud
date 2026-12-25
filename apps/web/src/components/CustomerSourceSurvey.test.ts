import { shouldShowCustomerSourceSurvey } from './CustomerSourceSurvey';

describe('shouldShowCustomerSourceSurvey', () => {
  it('shows for a user without a saved source on app pages', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/profile')).toBe(true);
  });

  it('does not show after a user answers or dismisses the survey', () => {
    expect(shouldShowCustomerSourceSurvey('GitHub', '/profile')).toBe(false);
    expect(shouldShowCustomerSourceSurvey('', '/profile')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(undefined, '/profile')).toBe(false);
  });

  it('does not show during product setup flows', () => {
    expect(
      shouldShowCustomerSourceSurvey(
        null,
        '/organizations/00000000-0000-0000-0000-000000000000/welcome'
      )
    ).toBe(false);
  });

  it('does not cover the credits purchase surface', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/credits')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(null, '/credits/')).toBe(false);
  });

  it('does not cover the usage analytics surface', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/usage')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(null, '/usage/')).toBe(false);
  });

  it('does not cover the BYOK key and connection surfaces', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/byok')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(null, '/byok/')).toBe(false);
    expect(
      shouldShowCustomerSourceSurvey(
        null,
        '/organizations/00000000-0000-0000-0000-000000000000/byok'
      )
    ).toBe(false);
  });

  it('does not cover the organizations list surface', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/organizations')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(null, '/organizations/')).toBe(false);
  });

  it('does not cover the Code Reviewer settings and onboarding surfaces', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/code-reviews')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(null, '/code-reviews/')).toBe(false);
    expect(
      shouldShowCustomerSourceSurvey(
        null,
        '/organizations/00000000-0000-0000-0000-000000000000/code-reviews'
      )
    ).toBe(false);
    expect(
      shouldShowCustomerSourceSurvey(
        null,
        '/organizations/00000000-0000-0000-0000-000000000000/code-reviews/review-md'
      )
    ).toBe(false);
  });

  it('does not cover the integrations surfaces', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/integrations')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(null, '/integrations/')).toBe(false);
    expect(shouldShowCustomerSourceSurvey(null, '/integrations/slack')).toBe(false);
    expect(
      shouldShowCustomerSourceSurvey(
        null,
        '/organizations/00000000-0000-0000-0000-000000000000/integrations'
      )
    ).toBe(false);
    expect(
      shouldShowCustomerSourceSurvey(
        null,
        '/organizations/00000000-0000-0000-0000-000000000000/integrations/slack'
      )
    ).toBe(false);
  });

  it('shows on routes adjacent to product setup flows', () => {
    expect(shouldShowCustomerSourceSurvey(null, '/code-reviews-extra')).toBe(true);
    expect(shouldShowCustomerSourceSurvey(null, '/integrations-extra')).toBe(true);
    expect(
      shouldShowCustomerSourceSurvey(
        null,
        '/organizations/00000000-0000-0000-0000-000000000000/welcome-back'
      )
    ).toBe(true);
  });
});
