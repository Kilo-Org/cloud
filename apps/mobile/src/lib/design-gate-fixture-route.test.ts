import { describe, expect, it } from 'vitest';

import { designGateFixtureRoute } from './design-gate-fixture-route';

describe('designGateFixtureRoute', () => {
  it.each(['off', 'on', 'org-off', 'org-on', 'org-read-only'])(
    'routes the BYOK catalog mode fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/byok-catalog-mode-fixture/${state}`)).toBe(
        `/(auth)/byok-catalog-mode-fixture?state=${state}`
      );
    }
  );

  it.each(['loading', 'error', 'enabled', 'disabled', 'read-only'])(
    'routes the BYOK fallback fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/byok-kilo-credits-fallback-fixture/${state}`)).toBe(
        `/(auth)/byok-kilo-credits-fallback-fixture?state=${state}`
      );
    }
  );

  it.each(['github-off', 'github-on', 'gitlab', 'read-only'])(
    'routes the Code Reviewer auto-resolve fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/code-reviewer-auto-resolve-fixture/${state}`)).toBe(
        `/(auth)/code-reviewer-auto-resolve-fixture?state=${state}`
      );
    }
  );

  it('keeps the existing usage scope and Auto routing fixture routes', () => {
    expect(designGateFixtureRoute('/dev/usage-scope-fixture/org-admin')).toBe(
      '/(auth)/usage-scope-fixture?state=org-admin'
    );
    expect(designGateFixtureRoute('/dev/org-auto-routing-fixture/enterprise-tab')).toBe(
      '/(auth)/org-auto-routing-fixture?state=enterprise-tab'
    );
  });

  it.each([
    'default-model-happy',
    'default-model-empty',
    'default-model-loading',
    'default-model-error',
    'model-details-happy',
    'model-details-empty',
    'model-details-loading',
    'model-details-error',
  ])('routes the org model sheets fixture state %s', state => {
    expect(designGateFixtureRoute(`/dev/org-model-sheets-fixture/${state}`)).toBe(
      `/(auth)/org-model-sheets-fixture?state=${state}`
    );
  });

  it('leaves other links for the remaining redirect handlers', () => {
    expect(designGateFixtureRoute('/dev/another-fixture/state')).toBeNull();
  });
});
