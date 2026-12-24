import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { hasPagesVerifiedPrimaryAddress } from './pages-verified-email';
import type { MailboxMethod } from '@/lib/user/verified-address';

const row = (
  provider: MailboxMethod['provider'],
  email: string,
  hosted_domain: string | null = null
): MailboxMethod => ({
  provider,
  email,
  hosted_domain,
  provider_account_id: `${provider}-subject`,
  uts_import_proof: null,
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
    [
      'Unicode primary domain and canonical hosted_domain',
      'ada@münchen.example.com',
      'xn--mnchen-3ya.example.com',
    ],
    [
      'canonical primary domain and Unicode hosted_domain',
      'ada@xn--mnchen-3ya.example.com',
      'münchen.example.com',
    ],
  ])('matches domain-verified WorkOS SSO across %s', (_label, primaryEmail, hostedDomain) => {
    expect(
      hasPagesVerifiedPrimaryAddress(primaryEmail, [
        row('workos', getDeliveredEmailAddress(primaryEmail), hostedDomain),
      ])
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

  it('fails closed on malformed or non-production proof observations', () => {
    const google = row('google', 'ada@kilo.test', 'kilo.test');
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        {
          ...google,
          uts_import_proof: {
            observedAt: '2026-01-01T00:00:00.000Z',
            sourceEnvironment: 'production',
          } as never,
        },
      ])
    ).toBe(false);

    const staging = {
      ...google,
      uts_import_proof: {
        provider: 'google',
        providerAccountId: 'google-subject',
        subject: 'google-subject',
        issuer: 'https://accounts.google.com',
        clientId: 'client',
        googleHostedDomain: 'kilo.test',
        verifiedEmail: 'ada@kilo.test',
        observedAt: '2026-01-01T00:00:00.000Z',
        sourceEnvironment: 'staging',
      } as never,
    };
    expect(hasPagesVerifiedPrimaryAddress('ada@kilo.test', [staging])).toBe(true);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [staging], { servingProduction: true })
    ).toBe(false);
  });

  it('enforces proof matching, handoff receipts, and production serving for WorkOS SSO rows', () => {
    const workos = row('workos', 'ada@kilo.test', 'kilo.test');
    const proof = (overrides: Record<string, unknown> = {}) => ({
      provider: 'workos',
      providerAccountId: 'workos-subject',
      subject: 'workos-subject',
      issuer: 'https://api.workos.com',
      clientId: 'client',
      verifiedEmail: null,
      workosConnectionId: 'conn_1',
      workosOrganizationId: 'org_1',
      observedAt: '2026-01-01T00:00:00.000Z',
      sourceEnvironment: 'production',
      ...overrides,
    });

    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        { ...workos, uts_import_proof: proof() as never },
      ])
    ).toBe(true);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        { ...workos, uts_import_proof: proof({ providerAccountId: 'other' }) as never },
      ])
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        { ...workos, uts_import_proof: { observedAt: '2026-01-01T00:00:00.000Z' } as never },
      ])
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress(
        'ada@kilo.test',
        [{ ...workos, uts_import_proof: proof({ sourceEnvironment: 'staging' }) as never }],
        { servingProduction: true }
      )
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [workos], {
        handoffReceipts: [
          {
            provider: 'workos',
            providerAccountId: 'workos-subject',
            receiptAt: '2026-01-01T00:05:00.000Z',
          },
        ],
      })
    ).toBe(false);
  });
});
