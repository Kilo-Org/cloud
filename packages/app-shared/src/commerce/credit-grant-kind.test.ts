import { describe, expect, it } from 'vitest';

import { CREDIT_GRANT_KINDS, creditGrantKind, type CreditGrantKind } from './credit-grant-kind';

describe('creditGrantKind', () => {
  it('exposes every grant kind', () => {
    expect(CREDIT_GRANT_KINDS).toEqual(['purchase', 'pass', 'grant']);
  });

  it.each([
    { creditSource: 'stripe', isFree: false, expected: 'purchase' },
    { creditSource: 'stripe', isFree: true, expected: 'purchase' },
    { creditSource: 'google_play', isFree: false, expected: 'purchase' },
    { creditSource: 'apple', isFree: false, expected: 'purchase' },
    { creditSource: 'pass', isFree: false, expected: 'pass' },
    { creditSource: 'pass', isFree: true, expected: 'pass' },
    { creditSource: 'admin', isFree: false, expected: 'grant' },
    { creditSource: 'admin', isFree: true, expected: 'grant' },
    { creditSource: null, isFree: true, expected: 'grant' },
    { creditSource: null, isFree: false, expected: 'purchase' },
    { creditSource: 'unknown', isFree: true, expected: 'grant' },
    { creditSource: 'unknown', isFree: false, expected: 'purchase' },
  ] satisfies Array<{
    creditSource: string | null;
    isFree: boolean;
    expected: CreditGrantKind;
  }>)(
    'classifies $creditSource (isFree: $isFree) as $expected',
    ({ creditSource, isFree, expected }) => {
      expect(creditGrantKind({ creditSource, isFree })).toBe(expected);
    }
  );
});
