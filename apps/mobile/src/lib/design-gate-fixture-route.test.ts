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

  it.each(['list', 'list-empty-custom', 'edit-builtin-default', 'edit-builtin-overridden'])(
    'routes the organization modes fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/org-modes-fixture/${state}`)).toBe(
        `/(auth)/org-modes-fixture?state=${state}`
      );
    }
  );

  it.each(['multi-running', 'multi-completed-fallback', 'open', 'single'])(
    'routes the Code Reviewer attempt picker fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/code-review-attempt-picker-fixture/${state}`)).toBe(
        `/(auth)/code-review-attempt-picker-fixture?state=${state}`
      );
    }
  );

  it.each(['enabled', 'disabled', 'saving', 'read-only', 'loading', 'error', 'unavailable'])(
    'routes the providers gateways fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/providers-gateways-fixture/${state}`)).toBe(
        `/(auth)/providers-gateways-fixture?state=${state}`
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

  it.each(['interrupted', 'restarted', 'output-limit'])(
    'routes the runtime continuation fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/runtime-continuation-fixture/${state}`)).toBe(
        `/(auth)/runtime-continuation-fixture?state=${state}`
      );
    }
  );

  it.each(['webhook-off', 'webhook-on', 'scheduled-on', 'edit-on'])(
    'routes the trigger skip-if-running fixture state %s',
    state => {
      expect(designGateFixtureRoute(`/dev/trigger-skip-if-running-fixture/${state}`)).toBe(
        `/(auth)/trigger-skip-if-running-fixture?state=${state}`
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
