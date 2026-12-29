import { describe, expect, it } from 'vitest';

import { encodeRouteSegment } from '@/lib/route-params';

import {
  FEATURE_ADOPTION_COPY_KEYS,
  type FeatureAdoptionCheck,
  type FeatureAdoptionKey,
  featureAdoptionSummary,
  resolveFeatureAdoptionDestination,
} from './feature-adoption';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const UNSAFE_ORGANIZATION_ID = '../../foreign';

const KEYS: readonly FeatureAdoptionKey[] = [
  'source-control-integration',
  'code-reviewer',
  'security-agent',
  'team-integration',
  'cloud-agent-used',
];

function check(key: FeatureAdoptionKey, adopted: boolean): FeatureAdoptionCheck {
  return {
    key,
    title: key,
    description: key,
    adopted,
    adoptedLabel: key,
    notAdoptedLabel: key,
    actionLabel: key,
    actionUrl: key,
  };
}

describe('featureAdoptionSummary', () => {
  it('counts adopted checks and rounds the adoption percentage', () => {
    const checks = KEYS.map((key, index) => check(key, index < 3));

    expect(featureAdoptionSummary(checks)).toEqual({
      adoptedCount: 3,
      totalCount: 5,
      percent: 60,
    });
  });

  it('reports zero progress for an empty checklist', () => {
    expect(featureAdoptionSummary([])).toEqual({
      adoptedCount: 0,
      totalCount: 0,
      percent: 0,
    });
  });
});

describe('resolveFeatureAdoptionDestination', () => {
  it('opens the organization integrations screen for source control and team workflow', () => {
    const expected = `/(app)/(tabs)/(3_profile)/integrations?org=${encodeURIComponent(UNSAFE_ORGANIZATION_ID)}`;

    expect(
      resolveFeatureAdoptionDestination('source-control-integration', UNSAFE_ORGANIZATION_ID, true)
    ).toBe(expected);
    expect(
      resolveFeatureAdoptionDestination('team-integration', UNSAFE_ORGANIZATION_ID, false)
    ).toBe(expected);
  });

  it('encodes the organization id for the Code Reviewer route', () => {
    expect(resolveFeatureAdoptionDestination('code-reviewer', UNSAFE_ORGANIZATION_ID, true)).toBe(
      `/(app)/code-reviewer/${encodeRouteSegment(UNSAFE_ORGANIZATION_ID)}`
    );
    expect(resolveFeatureAdoptionDestination('code-reviewer', ORGANIZATION_ID, false)).toBe(
      `/(app)/code-reviewer/${ORGANIZATION_ID}`
    );
  });

  it('opens the Security Agent scope for the organization', () => {
    expect(resolveFeatureAdoptionDestination('security-agent', ORGANIZATION_ID, true)).toBe(
      `/(app)/security-agent/${ORGANIZATION_ID}`
    );
  });

  it('opens sessions when Cloud Agent was used and new chat when it was not', () => {
    expect(resolveFeatureAdoptionDestination('cloud-agent-used', ORGANIZATION_ID, true)).toBe(
      '/(app)/(tabs)/(2_agents)'
    );
    expect(resolveFeatureAdoptionDestination('cloud-agent-used', ORGANIZATION_ID, false)).toBe(
      '/(app)/agent-chat/new'
    );
  });
});

describe('FEATURE_ADOPTION_COPY_KEYS', () => {
  it('defines localized copy keys for every checklist item', () => {
    expect(Object.keys(FEATURE_ADOPTION_COPY_KEYS).sort()).toEqual([...KEYS].sort());
    for (const key of KEYS) {
      const copy = FEATURE_ADOPTION_COPY_KEYS[key];
      expect(copy.titleKey).toBe(`usage.featureAdoption.checks.${key}.title`);
      expect(copy.descriptionKey).toBe(`usage.featureAdoption.checks.${key}.description`);
      expect(copy.adoptedKey).toBe(`usage.featureAdoption.checks.${key}.adopted`);
      expect(copy.notAdoptedKey).toBe(`usage.featureAdoption.checks.${key}.notAdopted`);
    }
  });
});
