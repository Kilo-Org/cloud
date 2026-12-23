import { expect, it } from '@jest/globals';
import { compareModelRows } from './modelOrder';
import { matchesPolicyFilters, NO_POLICY_FILTERS, type RequirementFilter } from './policyFilters';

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
  ['all', ['plain', 'openrouter', 'byok', 'both']],
  ['openrouter', ['openrouter', 'both']],
  ['byok', ['byok', 'both']],
  ['none', ['plain']],
])('filters by requirement %s', (requirement, expected) => {
  const row = (name: string, openRouterRequired: boolean, byokRequired: boolean) => ({
    name,
    trains: false,
    retainsPrompts: false,
    openRouterRequired,
    byokRequired,
  });
  const rows = [
    row('plain', false, false),
    row('openrouter', true, false),
    row('byok', false, true),
    row('both', true, true),
  ];
  expect(
    rows
      .filter(item => matchesPolicyFilters(item, { ...NO_POLICY_FILTERS, requirement }))
      .map(item => item.name)
  ).toEqual(expected);
});
