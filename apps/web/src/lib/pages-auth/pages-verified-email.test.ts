import type { AuthProviderId } from '@kilocode/db/schema-types';
import { hasPagesVerifiedPrimaryAddress } from './pages-verified-email';

type ProviderRow = {
  provider: AuthProviderId;
  email: string;
  hosted_domain: string | null;
};

const row = (
  provider: AuthProviderId,
  email: string,
  hosted_domain: string | null = null
): ProviderRow => ({
  provider,
  email,
  hosted_domain,
});

describe('hasPagesVerifiedPrimaryAddress', () => {
  test.each([
    ['Workspace Google', [row('google', 'ada@kilo.test', 'kilo.test')]],
    ['Anaconda', [row('anaconda', 'ada@kilo.test', '@@anaconda@@')]],
    ['Email', [row('email', 'ada@kilo.test', '@@email@@')]],
    ['Workspace Google differing only in case', [row('google', 'Ada@Kilo.TEST', 'kilo.test')]],
    ['domain-verified WorkOS SSO', [row('workos', 'ada@kilo.test', 'kilo.test')]],
    [
      'domain-verified WorkOS SSO with mixed-case provider email',
      [row('workos', 'Ada@Kilo.TEST', 'kilo.test')],
    ],
    [
      'domain-verified WorkOS SSO alongside unverified rows',
      [
        row('github', 'ada@kilo.test', '@@github@@'),
        row('workos', 'ada@kilo.test', null),
        row('workos', 'ada@kilo.test', 'kilo.test'),
      ],
    ],
  ])('returns true for %s', (_label, providers) => {
    expect(hasPagesVerifiedPrimaryAddress('ada@kilo.test', providers)).toBe(true);
  });

  test('returns true for a consumer Google row on a Gmail address', () => {
    expect(
      hasPagesVerifiedPrimaryAddress('ada@gmail.com', [
        row('google', 'ada@gmail.com', '@@personal@@'),
      ])
    ).toBe(true);
  });

  test('matches domain-verified WorkOS SSO when primaryEmail has mixed case', () => {
    expect(
      hasPagesVerifiedPrimaryAddress('Ada@Kilo.TEST', [row('workos', 'ada@kilo.test', 'kilo.test')])
    ).toBe(true);
  });

  test.each([
    ['SCIM-only WorkOS row (hosted_domain: null)', [row('workos', 'ada@kilo.test', null)]],
    [
      'WorkOS row with @@sso_unknown@@ hosted_domain',
      [row('workos', 'ada@kilo.test', '@@sso_unknown@@')],
    ],
    ['WorkOS row with mismatched hosted_domain', [row('workos', 'ada@kilo.test', 'other.test')]],
    ['WorkOS row with non-lowercased hosted_domain', [row('workos', 'ada@kilo.test', 'KILO.TEST')]],
    ['WorkOS row for a + alias', [row('workos', 'ada+pages@kilo.test', 'kilo.test')]],
    [
      'WorkOS row for a different address on the same domain',
      [row('workos', 'grace@kilo.test', 'kilo.test')],
    ],
    [
      'consumer Google row for an address Google does not own',
      [row('google', 'ada@kilo.test', '@@personal@@')],
    ],
    ['Google row with no hosted domain', [row('google', 'ada@kilo.test', null)]],
    [
      'unverified providers even when hosted_domain matches primary domain',
      [row('github', 'ada@kilo.test', 'kilo.test'), row('apple', 'ada@kilo.test', 'kilo.test')],
    ],
    ['empty provider list', []],
  ])('returns false for %s', (_label, providers) => {
    expect(hasPagesVerifiedPrimaryAddress('ada@kilo.test', providers)).toBe(false);
  });

  test.each([
    ['no @ separator', 'not-an-email', '@@sso_unknown@@'],
    ['empty domain after @', 'ada@', ''],
  ])('returns false when primaryEmail has %s', (_label, primaryEmail, hostedDomain) => {
    expect(
      hasPagesVerifiedPrimaryAddress(primaryEmail, [row('workos', primaryEmail, hostedDomain)])
    ).toBe(false);
  });
});
