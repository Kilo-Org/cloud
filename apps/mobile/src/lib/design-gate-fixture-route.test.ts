import { describe, expect, it } from 'vitest';

import { designGateFixtureRoute } from './design-gate-fixture-route';

describe('designGateFixtureRoute', () => {
  it.each(['loading', 'error', 'enabled', 'disabled', 'read-only'])(
    'routes the BYOK fallback fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/byok-kilo-credits-fallback-fixture/${state}`)).toBe(
        `/(auth)/byok-kilo-credits-fallback-fixture?state=${state}`
      );
    }
  );

  it.each(['enabled', 'disabled', 'read-only', 'loading', 'error', 'unavailable'])(
    'routes the organization new models policy fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/org-new-models-policy-fixture/${state}`)).toBe(
        `/(auth)/org-new-models-policy-fixture?state=${state}`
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

  it('leaves other links for the remaining redirect handlers', () => {
    expect(designGateFixtureRoute('/dev/another-fixture/state')).toBeNull();
  });
});
