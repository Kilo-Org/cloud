jest.mock('./organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { decideOrganizationSsoPolicy } from '@kilocode/app-shared/organizations/sso-policy';
import {
  ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES,
  ORGANIZATION_SSO_POLICY_CACHE_TTL_MS,
  invalidateAllOrganizationSsoPolicyCache,
  invalidateOrganizationSsoPolicyCache,
  resolveCachedOrganizationSsoPolicy,
} from './organization-sso-policy-cache';
import { resolveEffectiveOrganizationSsoPolicy } from './organization-sso-policy';

const mockedResolve = jest.mocked(resolveEffectiveOrganizationSsoPolicy);

function notRequired(organizationId: string) {
  return { status: 'not_required' as const, organizationId };
}

function required(organizationId: string) {
  return {
    status: 'required' as const,
    organizationId,
    source: 'self' as const,
    sourceOrganizationId: organizationId,
    domains: ['example.com'],
    workosOrganizationId: 'org_workos',
  };
}

describe('organization SSO policy cache', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    invalidateAllOrganizationSsoPolicyCache();
  });

  it('serves a repeated poll from cache until the TTL expires', async () => {
    let now = 1_000;
    const clock = () => now;
    mockedResolve.mockResolvedValue(required('org-1'));

    await expect(resolveCachedOrganizationSsoPolicy('ORG-1', { now: clock })).resolves.toEqual(
      required('org-1')
    );
    await expect(resolveCachedOrganizationSsoPolicy('org-1', { now: clock })).resolves.toEqual(
      required('org-1')
    );
    expect(mockedResolve).toHaveBeenCalledTimes(1);
    expect(mockedResolve).toHaveBeenCalledWith('org-1');

    now += ORGANIZATION_SSO_POLICY_CACHE_TTL_MS - 1;
    await resolveCachedOrganizationSsoPolicy('org-1', { now: clock });
    expect(mockedResolve).toHaveBeenCalledTimes(1);

    now += 1;
    await resolveCachedOrganizationSsoPolicy('org-1', { now: clock });
    expect(mockedResolve).toHaveBeenCalledTimes(2);
  });

  it('serves not_required decisions from cache', async () => {
    mockedResolve.mockResolvedValue(notRequired('org-2'));

    await resolveCachedOrganizationSsoPolicy('org-2');
    await resolveCachedOrganizationSsoPolicy('org-2');

    expect(mockedResolve).toHaveBeenCalledTimes(1);
  });

  it('evicts the oldest entry when the bounded cache is full', async () => {
    mockedResolve.mockImplementation(async organizationId => notRequired(organizationId));
    const now = () => 1_000;

    for (let index = 0; index <= ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES; index += 1) {
      await resolveCachedOrganizationSsoPolicy(`org-${index}`, { now });
    }
    expect(mockedResolve).toHaveBeenCalledTimes(ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES + 1);

    await resolveCachedOrganizationSsoPolicy(`org-${ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES}`, {
      now,
    });
    expect(mockedResolve).toHaveBeenCalledTimes(ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES + 1);

    await resolveCachedOrganizationSsoPolicy('org-0', { now });
    expect(mockedResolve).toHaveBeenCalledTimes(ORGANIZATION_SSO_POLICY_CACHE_MAX_ENTRIES + 2);
  });

  it('deduplicates concurrent loads for one organization', async () => {
    let settle!: (policy: ReturnType<typeof required>) => void;
    mockedResolve.mockImplementation(
      () =>
        new Promise(resolve => {
          settle = resolve;
        })
    );

    const first = resolveCachedOrganizationSsoPolicy('org-concurrent');
    const second = resolveCachedOrganizationSsoPolicy('org-concurrent');
    expect(mockedResolve).toHaveBeenCalledTimes(1);

    settle(required('org-concurrent'));
    await expect(Promise.all([first, second])).resolves.toEqual([
      required('org-concurrent'),
      required('org-concurrent'),
    ]);

    await resolveCachedOrganizationSsoPolicy('org-concurrent');
    expect(mockedResolve).toHaveBeenCalledTimes(1);
  });

  it('drops a loaded answer when the organization is invalidated mid-load', async () => {
    let settle!: (policy: ReturnType<typeof required>) => void;
    mockedResolve.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          settle = resolve;
        })
    );
    mockedResolve.mockResolvedValue(required('org-invalidated'));

    const pending = resolveCachedOrganizationSsoPolicy('org-invalidated');
    invalidateOrganizationSsoPolicyCache('ORG-INVALIDATED');
    const afterInvalidation = resolveCachedOrganizationSsoPolicy('org-invalidated');
    expect(mockedResolve).toHaveBeenCalledTimes(2);
    settle(required('org-invalidated'));
    await expect(pending).resolves.toEqual(required('org-invalidated'));
    await expect(afterInvalidation).resolves.toEqual(required('org-invalidated'));

    await resolveCachedOrganizationSsoPolicy('org-invalidated');
    expect(mockedResolve).toHaveBeenCalledTimes(2);
  });

  it('evicts cached children when their parent organization is invalidated', async () => {
    const row = (id: string, parentOrganizationId: string | null) => ({
      id,
      deletedAt: null,
      domains: [],
      parentOrganizationId,
      parentId: parentOrganizationId,
      parentDeletedAt: null,
      parentDomains: [],
      parentParentOrganizationId: null,
    });
    const childPolicy = decideOrganizationSsoPolicy(
      {
        organizationsById: new Map([
          ['org-parent', row('org-parent', null)],
          ['org-child', row('org-child', 'org-parent')],
        ]),
        authoritiesByDomain: new Map(),
      },
      'org-child'
    );
    mockedResolve.mockImplementation(async organizationId =>
      organizationId === 'org-child' ? childPolicy : notRequired(organizationId)
    );

    await resolveCachedOrganizationSsoPolicy('org-parent');
    await resolveCachedOrganizationSsoPolicy('org-child');
    expect(mockedResolve).toHaveBeenCalledTimes(2);

    invalidateOrganizationSsoPolicyCache('ORG-PARENT');

    await resolveCachedOrganizationSsoPolicy('org-parent');
    expect(mockedResolve).toHaveBeenCalledTimes(3);
    await resolveCachedOrganizationSsoPolicy('org-child');
    expect(mockedResolve).toHaveBeenCalledTimes(4);
  });

  it('does not retain a synchronously rejected load in flight', async () => {
    mockedResolve.mockImplementationOnce(() => {
      throw new Error('loader failed synchronously');
    });
    mockedResolve.mockResolvedValue(required('org-sync-throw'));

    await expect(resolveCachedOrganizationSsoPolicy('org-sync-throw')).rejects.toThrow(
      'loader failed synchronously'
    );
    await expect(resolveCachedOrganizationSsoPolicy('org-sync-throw')).resolves.toEqual(
      required('org-sync-throw')
    );

    expect(mockedResolve).toHaveBeenCalledTimes(2);
  });

  it('does not cache misconfigured decisions', async () => {
    const misconfigured = {
      status: 'misconfigured' as const,
      organizationId: 'org-misconfigured',
      reason: 'ambiguous_domain' as const,
    };
    mockedResolve.mockResolvedValue(misconfigured);

    await expect(resolveCachedOrganizationSsoPolicy('org-misconfigured')).resolves.toEqual(
      misconfigured
    );
    await expect(resolveCachedOrganizationSsoPolicy('org-misconfigured')).resolves.toEqual(
      misconfigured
    );

    expect(mockedResolve).toHaveBeenCalledTimes(2);
  });

  it('does not cache failed loads', async () => {
    const failure = new Error('primary unavailable');
    mockedResolve.mockRejectedValue(failure);

    await expect(resolveCachedOrganizationSsoPolicy('org-error')).rejects.toThrow(failure);
    await expect(resolveCachedOrganizationSsoPolicy('org-error')).rejects.toThrow(failure);

    expect(mockedResolve).toHaveBeenCalledTimes(2);
  });
});
