import { describe, expect, it } from 'vitest';

import { featureAdoptionHref, summarizeFeatureAdoption } from './feature-adoption';

describe('summarizeFeatureAdoption', () => {
  it('reports zero progress for an empty checklist', () => {
    expect(summarizeFeatureAdoption([])).toEqual({
      adoptedCount: 0,
      totalCount: 0,
      adoptionPercent: 0,
    });
  });

  it('counts adopted checks and rounds their share', () => {
    expect(
      summarizeFeatureAdoption([
        { adopted: true },
        { adopted: false },
        { adopted: true },
        { adopted: false },
        { adopted: false },
      ])
    ).toEqual({
      adoptedCount: 2,
      totalCount: 5,
      adoptionPercent: 40,
    });
  });

  it('rounds a fractional percentage to the nearest whole number', () => {
    expect(
      summarizeFeatureAdoption([{ adopted: true }, { adopted: true }, { adopted: false }])
    ).toEqual({
      adoptedCount: 2,
      totalCount: 3,
      adoptionPercent: 67,
    });
  });
});

describe('featureAdoptionHref', () => {
  it.each([
    ['source-control-integration', '/(app)/(tabs)/(3_profile)/integrations?org=org-1'],
    ['code-reviewer', '/(app)/code-reviewer/org-1'],
    ['security-agent', '/(app)/security-agent/org-1'],
    ['team-integration', '/(app)/(tabs)/(3_profile)/integrations?org=org-1'],
    ['cloud-agent-used', '/(app)/(tabs)/(2_agents)'],
  ] as const)('maps %s to its native destination', (key, expected) => {
    expect(featureAdoptionHref(key, 'org-1')).toBe(expected);
  });

  it('encodes the organization id on the routes that carry it as a path or query value', () => {
    const organizationId = 'org one/two';

    expect(featureAdoptionHref('source-control-integration', organizationId)).toBe(
      '/(app)/(tabs)/(3_profile)/integrations?org=org%20one%2Ftwo'
    );
    expect(featureAdoptionHref('code-reviewer', organizationId)).toBe(
      '/(app)/code-reviewer/org%20one%2Ftwo'
    );
    expect(featureAdoptionHref('team-integration', organizationId)).toBe(
      '/(app)/(tabs)/(3_profile)/integrations?org=org%20one%2Ftwo'
    );
  });
});
