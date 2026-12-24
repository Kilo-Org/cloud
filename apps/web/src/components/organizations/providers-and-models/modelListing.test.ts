import { expect, it } from '@jest/globals';
import { compareModelRows } from './modelOrder';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import {
  matchesPolicyFilters,
  NO_POLICY_FILTERS,
  type RegionFilter,
  type RequirementFilter,
} from './policyFilters';

it('lists recommended models in their order, then the rest by name', () => {
  const row = (modelName: string, preferredIndex?: number) => ({
    modelId: modelName,
    modelName,
    preferredIndex,
  });
  const rows = [
    row('OpenAI: GPT-10'),
    row('Zeta', 0),
    row('OpenAI: GPT-5'),
    row('anthropic: Claude'),
    row('Alpha', 1),
  ];
  expect(rows.sort(compareModelRows).map(item => item.modelName)).toEqual([
    'Zeta',
    'Alpha',
    'anthropic: Claude',
    'OpenAI: GPT-5',
    'OpenAI: GPT-10',
  ]);
});

it.each<[RequirementFilter, string[]]>([
  ['all', ['plain', 'openrouter', 'byok', 'both', 'mixed']],
  ['openrouter', ['openrouter', 'both']],
  ['byok', ['byok', 'both']],
  ['either', ['openrouter', 'byok', 'both', 'mixed']],
  ['none', ['plain']],
])('filters by requirement %s', (requirement, expected) => {
  const row = (
    name: string,
    openRouterRequired: boolean,
    byokRequired: boolean,
    hasUnrestrictedRoute = false
  ) => ({
    name,
    trains: false,
    retainsPrompts: false,
    requirements: { openRouterRequired, byokRequired, hasUnrestrictedRoute },
    inferenceRegions: undefined,
  });
  const rows = [
    row('plain', false, false, true),
    row('openrouter', true, false),
    row('byok', false, true),
    row('both', true, true),
    row('mixed', false, false),
  ];
  expect(
    rows
      .filter(item => matchesPolicyFilters(item, { ...NO_POLICY_FILTERS, requirement }))
      .map(item => item.name)
  ).toEqual(expected);
});

it.each([
  { requirement: 'openrouter' },
  { requirement: 'byok' },
  { requirement: 'either' },
  { requirement: 'none' },
  { trains: 'yes' },
  { trains: 'no' },
  { retainsPrompts: 'yes' },
  { retainsPrompts: 'no' },
  { region: 'eu' },
  { region: 'not-eu' },
] as const)('never selects rows with unknown values by %j', filter => {
  const unknown = {
    trains: undefined,
    retainsPrompts: undefined,
    requirements: undefined,
    inferenceRegions: undefined,
  };
  expect(matchesPolicyFilters(unknown, NO_POLICY_FILTERS)).toBe(true);
  expect(matchesPolicyFilters(unknown, { ...NO_POLICY_FILTERS, ...filter })).toBe(false);
});

it('separates models available in a region from unavailable ones', () => {
  const matches = (inferenceRegions: OrganizationDataRegion[], region: RegionFilter) =>
    matchesPolicyFilters(
      { trains: undefined, retainsPrompts: undefined, requirements: undefined, inferenceRegions },
      { ...NO_POLICY_FILTERS, region }
    );
  expect(matches(['us', 'eu'], 'eu')).toBe(true);
  expect(matches(['us', 'eu'], 'not-eu')).toBe(false);
  expect(matches(['us'], 'eu')).toBe(false);
  expect(matches(['us'], 'not-eu')).toBe(true);
  expect(matches([], 'not-eu')).toBe(true);
});
