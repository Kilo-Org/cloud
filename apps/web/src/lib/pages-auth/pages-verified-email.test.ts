import type { AuthProviderId } from '@kilocode/db/schema-types';
import { hasPagesVerifiedPrimaryAddress } from './pages-verified-email';

type ProviderRow = {
  provider: AuthProviderId;
  email: string;
  hosted_domain: string | null;
  provider_account_id: string;
  uts_import_proof: unknown;
};

const row = (
  provider: AuthProviderId,
  email: string,
  hosted_domain: string | null = null,
  overrides: Partial<ProviderRow> = {}
): ProviderRow => ({
  provider,
  email,
  hosted_domain,
  provider_account_id: `${provider}-subject`,
  uts_import_proof: null,
  ...overrides,
});

const observedAt = '2026-01-01T00:00:00.000Z';
const oauthProof = (overrides: Record<string, unknown> = {}) => ({
  provider: 'github',
  providerAccountId: 'github-subject',
  subject: 'github-subject',
  issuer: 'https://github.com/login/oauth',
  clientId: 'client',
  verifiedEmail: 'ada@kilo.test',
  observedAt,
  sourceEnvironment: 'production',
  ...overrides,
});
const workosProof = (overrides: Record<string, unknown> = {}) => ({
  provider: 'workos',
  providerAccountId: 'workos-subject',
  subject: 'workos-subject',
  issuer: 'https://api.workos.com',
  clientId: 'client',
  verifiedEmail: null,
  workosConnectionId: 'conn_1',
  workosOrganizationId: 'org_1',
  observedAt,
  sourceEnvironment: 'production',
  ...overrides,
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

  test('fails closed for a quarantined account even with a verified method', () => {
    expect(
      hasPagesVerifiedPrimaryAddress(
        'ada@kilo.test',
        [row('google', 'ada@kilo.test', 'kilo.test')],
        { quarantined: true }
      )
    ).toBe(false);
  });

  test('accepts a complete OAuth proof and rejects malformed, mismatched, and withdrawn proofs', () => {
    const proofRow = (overrides: Partial<ProviderRow> = {}, proofOverrides = {}) =>
      row('github', 'ada@kilo.test', null, {
        uts_import_proof: oauthProof(proofOverrides),
        ...overrides,
      });

    expect(hasPagesVerifiedPrimaryAddress('ada@kilo.test', [proofRow()])).toBe(true);

    for (const invalid of [
      { observedAt, sourceEnvironment: 'production' },
      'not-json',
      oauthProof({ providerAccountId: 'other-subject' }),
      oauthProof({ subject: 'other-subject' }),
      oauthProof({ verifiedEmail: 'grace@kilo.test' }),
    ]) {
      expect(
        hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
          row('github', 'ada@kilo.test', null, { uts_import_proof: invalid }),
        ])
      ).toBe(false);
    }

    const receipts = [
      {
        provider: 'github',
        providerAccountId: 'github-subject',
        receiptAt: '2026-01-01T00:05:00.000Z',
      },
    ];
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [proofRow()], { handoffReceipts: receipts })
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress(
        'ada@kilo.test',
        [proofRow({}, { observedAt: '2026-01-01T00:05:10.001Z' })],
        { handoffReceipts: receipts }
      )
    ).toBe(true);
  });

  test('rejects legacy proof-bearing methods without authoritative Google evidence', () => {
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        row('google', 'ada@kilo.test', null, {
          uts_import_proof: oauthProof({
            provider: 'google',
            providerAccountId: 'google-subject',
            subject: 'google-subject',
            googleHostedDomain: null,
          }),
        }),
      ])
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        row('google', 'ada@kilo.test', 'kilo.test', {
          uts_import_proof: oauthProof({
            provider: 'google',
            providerAccountId: 'google-subject',
            subject: 'google-subject',
            googleHostedDomain: 'kilo.test',
          }),
        }),
      ])
    ).toBe(true);
  });

  test('gates non-production proofs while serving production', () => {
    const staging = row('github', 'ada@kilo.test', null, {
      uts_import_proof: oauthProof({ sourceEnvironment: 'staging' }),
    });
    expect(hasPagesVerifiedPrimaryAddress('ada@kilo.test', [staging])).toBe(true);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [staging], { servingProduction: true })
    ).toBe(false);
  });

  test('withdraws a legacy WorkOS row while a handoff receipt is unresolved', () => {
    const receipts = [
      {
        provider: 'workos',
        providerAccountId: 'workos-subject',
        receiptAt: '2026-01-01T00:05:00.000Z',
      },
    ];
    expect(
      hasPagesVerifiedPrimaryAddress(
        'ada@kilo.test',
        [row('workos', 'ada@kilo.test', 'kilo.test')],
        { handoffReceipts: receipts }
      )
    ).toBe(false);
  });

  test('validates WorkOS proofs for schema, binding, environment, and handoff withdrawal', () => {
    const proofRow = (proofOverrides = {}, rowOverrides: Partial<ProviderRow> = {}) =>
      row('workos', 'ada@kilo.test', 'kilo.test', {
        uts_import_proof: workosProof(proofOverrides),
        ...rowOverrides,
      });

    expect(hasPagesVerifiedPrimaryAddress('ada@kilo.test', [proofRow()])).toBe(true);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [proofRow()], { servingProduction: true })
    ).toBe(true);
    expect(
      hasPagesVerifiedPrimaryAddress(
        'ada@kilo.test',
        [proofRow({ sourceEnvironment: 'staging' })],
        {
          servingProduction: true,
        }
      )
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        proofRow({}, { uts_import_proof: { observedAt, sourceEnvironment: 'production' } }),
      ])
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [
        proofRow({ providerAccountId: 'other-subject' }),
      ])
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [proofRow({ subject: 'other-subject' })])
    ).toBe(false);

    const receipts = [
      {
        provider: 'workos',
        providerAccountId: 'workos-subject',
        receiptAt: '2026-01-01T00:05:00.000Z',
      },
    ];
    expect(
      hasPagesVerifiedPrimaryAddress('ada@kilo.test', [proofRow()], { handoffReceipts: receipts })
    ).toBe(false);
    expect(
      hasPagesVerifiedPrimaryAddress(
        'ada@kilo.test',
        [proofRow({ observedAt: '2026-01-01T00:05:10.001Z' })],
        { handoffReceipts: receipts }
      )
    ).toBe(true);
  });
});
