import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { EffectiveOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as SsoViewModule from './organization-sso-view';

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn() },
}));

const { resolveEffectiveOrganizationSsoPolicy } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const mockResolvePolicy = jest.mocked(resolveEffectiveOrganizationSsoPolicy);
const mockDb = jest.requireMock<{ db: { select: jest.Mock } }>(
  '@kilocode/web-shared/lib/drizzle'
).db;
const { loadOrganizationSsoView, toOrganizationSsoPolicyView } =
  jest.requireActual<typeof SsoViewModule>('./organization-sso-view');

function mockDomainRows(domains: string[]) {
  const orderBy = jest.fn(async () => domains.map(domain => ({ domain })));
  const where = jest.fn(() => ({ orderBy }));
  const from = jest.fn(() => ({ where }));
  mockDb.select.mockReturnValue({ from });
  return { from, where, orderBy };
}

describe('toOrganizationSsoPolicyView', () => {
  it('maps a self required policy', () => {
    expect(
      toOrganizationSsoPolicyView({
        status: 'required',
        organizationId: 'org-1',
        source: 'self',
        sourceOrganizationId: 'org-1',
        domains: ['example.com'],
      })
    ).toEqual({
      required: true,
      source: 'self',
      domains: ['example.com'],
      configurationError: false,
    });
  });

  it('maps a direct_parent required policy', () => {
    expect(
      toOrganizationSsoPolicyView({
        status: 'required',
        organizationId: 'org-2',
        source: 'direct_parent',
        sourceOrganizationId: 'org-1',
        domains: ['example.com'],
      })
    ).toEqual({
      required: true,
      source: 'direct_parent',
      domains: ['example.com'],
      configurationError: false,
    });
  });

  it('maps not_required to a non-required policy', () => {
    expect(
      toOrganizationSsoPolicyView({ status: 'not_required', organizationId: 'org-1' })
    ).toEqual({ required: false, source: null, domains: [], configurationError: false });
  });

  it('maps misconfigured to a non-required policy with configurationError', () => {
    expect(
      toOrganizationSsoPolicyView({
        status: 'misconfigured',
        organizationId: 'org-1',
        reason: 'invalid_domain',
      })
    ).toEqual({ required: false, source: null, domains: [], configurationError: true });
  });
});

describe('loadOrganizationSsoView', () => {
  beforeEach(() => {
    mockResolvePolicy.mockReset();
    mockDb.select.mockReset();
  });

  it('starts the policy and domain reads concurrently and returns both results', async () => {
    let resolvePolicy!: (policy: EffectiveOrganizationSsoPolicy) => void;
    const policyPromise = new Promise<EffectiveOrganizationSsoPolicy>(resolve => {
      resolvePolicy = resolve;
    });
    mockResolvePolicy.mockReturnValue(policyPromise);
    const query = mockDomainRows(['b.example.com', 'a.example.com']);

    const viewPromise = loadOrganizationSsoView('org-1');

    expect(mockResolvePolicy).toHaveBeenCalledWith('org-1');
    expect(mockDb.select).toHaveBeenCalledTimes(1);
    expect(query.orderBy).toHaveBeenCalledTimes(1);

    resolvePolicy({
      status: 'required',
      organizationId: 'org-1',
      source: 'self',
      sourceOrganizationId: 'org-1',
      domains: ['a.example.com'],
    });

    await expect(viewPromise).resolves.toEqual({
      sso_domains: ['b.example.com', 'a.example.com'],
      effectiveSsoPolicy: {
        required: true,
        source: 'self',
        domains: ['a.example.com'],
        configurationError: false,
      },
    });
  });
});
