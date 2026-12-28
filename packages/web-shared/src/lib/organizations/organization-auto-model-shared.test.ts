import { describe, expect, test } from '@jest/globals';
import { isOrganizationAutoRouteEligible } from '@kilocode/web-shared/lib/organizations/organization-auto-model-shared';

describe('isOrganizationAutoRouteEligible', () => {
  test('excludes custom LLM models', () => {
    expect(
      isOrganizationAutoRouteEligible({ id: 'anthropic/claude-sonnet-4', isCustomLlm: true }, false)
    ).toBe(false);
  });

  test('allows organization custom router targets regardless of model policy', () => {
    const model = { id: 'kilo-auto/custom/org/my-router', isCustomLlm: false };
    expect(isOrganizationAutoRouteEligible(model, false)).toBe(true);
    expect(isOrganizationAutoRouteEligible(model, true)).toBe(true);
  });

  test('allows kilo-auto target models only without an active policy and when listed', () => {
    const allowedModel = { id: 'kilo-auto/balanced', isCustomLlm: false };
    expect(isOrganizationAutoRouteEligible(allowedModel, false)).toBe(true);
    expect(isOrganizationAutoRouteEligible(allowedModel, true)).toBe(false);

    const unlistedModel = { id: 'kilo-auto/not-a-target', isCustomLlm: false };
    expect(isOrganizationAutoRouteEligible(unlistedModel, false)).toBe(false);
    expect(isOrganizationAutoRouteEligible(unlistedModel, true)).toBe(false);
  });

  test('allows other catalog models regardless of model policy', () => {
    const model = { id: 'anthropic/claude-sonnet-4', isCustomLlm: false };
    expect(isOrganizationAutoRouteEligible(model, false)).toBe(true);
    expect(isOrganizationAutoRouteEligible(model, true)).toBe(true);
  });
});
