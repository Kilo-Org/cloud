import { describe, expect, it } from 'vitest';
import {
  getWorktreeCredentialContainment,
  hasAnyCredentialContainment,
  hasFullCredentialContainment,
  hasIncompleteCredentialContainment,
  WORKTREE_CREDENTIAL_CONTAINMENT,
  type CredentialContainmentRequirements,
} from './credential-containment.js';

type PredicateCase = [
  label: string,
  containment: CredentialContainmentRequirements | null | undefined,
  any: boolean,
  full: boolean,
  incomplete: boolean,
];

describe('credential containment predicates', () => {
  const pairs: Array<[boolean, boolean]> = [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ];
  const cases: PredicateCase[] = [
    ['undefined', undefined, false, false, false],
    ['null', null, false, false, false],
    ...pairs.map(([kilocode, github]): PredicateCase => [
      `kilocode=${kilocode}, github=${github}`,
      { kilocode, github },
      kilocode || github,
      kilocode && github,
      kilocode !== true || github !== true,
    ]),
    ['worktreeScoped', { kilocode: true, github: true, worktreeScoped: true }, true, true, false],
    [
      'worktreeScoped partial',
      { kilocode: true, github: false, worktreeScoped: true },
      true,
      false,
      true,
    ],
  ];

  it.each(cases)('%s', (_label, containment, any, full, incomplete) => {
    expect(hasAnyCredentialContainment(containment)).toBe(any);
    expect(hasFullCredentialContainment(containment)).toBe(full);
    expect(hasIncompleteCredentialContainment(containment)).toBe(incomplete);
  });

  it('treats the worktree constant as full containment', () => {
    expect(hasAnyCredentialContainment(WORKTREE_CREDENTIAL_CONTAINMENT)).toBe(true);
    expect(hasFullCredentialContainment(WORKTREE_CREDENTIAL_CONTAINMENT)).toBe(true);
    expect(hasIncompleteCredentialContainment(WORKTREE_CREDENTIAL_CONTAINMENT)).toBe(false);
    expect(getWorktreeCredentialContainment()).toEqual(WORKTREE_CREDENTIAL_CONTAINMENT);
  });

  it('reports false/true as partial rather than full', () => {
    const partial: CredentialContainmentRequirements = { kilocode: false, github: true };
    expect(hasAnyCredentialContainment(partial)).toBe(true);
    expect(hasFullCredentialContainment(partial)).toBe(false);
    expect(hasIncompleteCredentialContainment(partial)).toBe(true);
  });
});
