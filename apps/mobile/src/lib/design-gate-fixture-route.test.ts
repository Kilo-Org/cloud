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

  it.each(['loading', 'empty', 'happy', 'error', 'read-only'])(
    'routes the Code Reviewer excluded branches fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/code-reviewer-excluded-branches-fixture/${state}`)).toBe(
        `/(auth)/code-reviewer-excluded-branches-fixture?state=${state}`
      );
    }
  );

  it.each([
    'browser-loading',
    'browser-happy',
    'browser-readonly',
    'browser-unreadable',
    'browser-error',
    'sync-loading',
    'sync-happy',
    'sync-readonly',
    'sync-unreadable',
    'sync-unreadable-readonly',
    'sync-error',
  ])('routes the organization policies fixture state %s', state => {
    expect(designGateFixtureRoute(`/dev/org-policies-fixture/${state}`)).toBe(
      `/(auth)/org-policies-fixture?state=${state}`
    );
  });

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
