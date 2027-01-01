import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { EffectiveMembershipSsoRow } from '@kilocode/web-shared/lib/organizations/effective-membership';
import type { resolveEffectiveOrganizationSsoPoliciesFromRows } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as EffectiveMembershipModule from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as OrganizationSsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type {
  resolveAccessibleOrganizationIds as ResolveAccessibleOrganizationIds,
  resolveSessionTenants as ResolveSessionTenants,
} from './accessible-organizations';

let resolveAccessibleOrganizationIds: typeof ResolveAccessibleOrganizationIds;
let resolveSessionTenants: typeof ResolveSessionTenants;

const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockLoadEffectiveMembershipSsoRows = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSelectCallerRoleRows = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveEffectiveOrganizationSsoPoliciesFromRows =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveEffectiveOrganizationSsoPolicies =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual('@kilocode/web-shared/routers/organizations/utils');
  return {
    ...(actual as Record<string, unknown>),
    ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<typeof EffectiveMembershipModule>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipSsoRows: (...args: unknown[]) =>
      mockLoadEffectiveMembershipSsoRows(...args),
    selectCallerRoleRows: (...args: unknown[]) => mockSelectCallerRoleRows(...args),
  };
});

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<typeof OrganizationSsoPolicyModule>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPoliciesFromRows: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPoliciesFromRows(...args),
    resolveEffectiveOrganizationSsoPolicies: (...args: unknown[]) =>
      mockResolveEffectiveOrganizationSsoPolicies(...args),
  };
});

type ActualPolicyResolver = {
  resolveEffectiveOrganizationSsoPoliciesFromRows: typeof resolveEffectiveOrganizationSsoPoliciesFromRows;
};

function membershipRow(
  overrides: Partial<EffectiveMembershipSsoRow> & { organizationId: string }
): EffectiveMembershipSsoRow {
  return {
    role: 'member',
    name: 'Organization',
    deletedAt: null,
    domains: [],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [],
    parentParentOrganizationId: null,
    workosOrganizationId: null,
    parentWorkosOrganizationId: null,
    authorityRows: [],
    ...overrides,
  };
}

const ctx = (fields: Record<string, unknown> = {}) =>
  ({ user: { id: 'user-1' }, ...fields }) as Parameters<typeof ResolveAccessibleOrganizationIds>[0];

describe('resolveAccessibleOrganizationIds', () => {
  const actualPolicyModule = jest.requireActual<ActualPolicyResolver>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );

  beforeAll(async () => {
    ({ resolveAccessibleOrganizationIds, resolveSessionTenants } =
      await import('./accessible-organizations'));
  });

  beforeEach(() => {
    mockEnsureOrganizationAccess.mockReset().mockResolvedValue(undefined);
    mockLoadEffectiveMembershipSsoRows.mockReset();
    mockSelectCallerRoleRows
      .mockReset()
      .mockRejectedValue(new Error('sequential membership read must not run'));
    mockResolveEffectiveOrganizationSsoPoliciesFromRows
      .mockReset()
      .mockImplementation((...args) =>
        actualPolicyModule.resolveEffectiveOrganizationSsoPoliciesFromRows(
          ...(args as Parameters<typeof resolveEffectiveOrganizationSsoPoliciesFromRows>)
        )
      );
    mockResolveEffectiveOrganizationSsoPolicies
      .mockReset()
      .mockRejectedValue(new Error('full policy query must not run'));
  });

  it('loads memberships and policy inputs in one combined read and admits matching rows', async () => {
    mockLoadEffectiveMembershipSsoRows.mockResolvedValueOnce([
      membershipRow({ organizationId: 'ORG_OPEN', name: 'Open Org' }),
      membershipRow({ organizationId: 'org_open', name: 'Open Org duplicate' }),
      membershipRow({
        organizationId: 'org_sso',
        name: 'SSO Org',
        domains: ['sso.example.com'],
        authorityRows: [
          {
            id: 'org_sso',
            domain: 'sso.example.com',
            matchedDomain: 'sso.example.com',
            parentOrganizationId: null,
            workosOrganizationId: null,
          },
        ],
      }),
    ]);

    const result = await resolveAccessibleOrganizationIds(
      ctx({ browserSso: { ssoOrganizationId: 'org_sso' } })
    );

    expect(result).toEqual(['org_open', 'org_sso']);
    expect(mockLoadEffectiveMembershipSsoRows).toHaveBeenCalledTimes(1);
    expect(mockLoadEffectiveMembershipSsoRows).toHaveBeenCalledWith('user-1');
    expect(mockResolveEffectiveOrganizationSsoPoliciesFromRows).toHaveBeenCalledTimes(1);
    const [policyRows, candidateIds] = mockResolveEffectiveOrganizationSsoPoliciesFromRows.mock
      .calls[0] as [Array<{ id: string; domains: string[] }>, string[]];
    expect(candidateIds).toEqual(['org_open', 'org_sso']);
    expect(policyRows.map(row => row.id)).toEqual(['org_open', 'org_sso']);
    expect(policyRows[1]?.domains).toEqual(['sso.example.com']);
    expect(mockSelectCallerRoleRows).not.toHaveBeenCalled();
    expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
  });

  it('excludes SSO-required organizations when the credential carries no matching proof', async () => {
    mockLoadEffectiveMembershipSsoRows.mockResolvedValueOnce([
      membershipRow({ organizationId: 'org_open' }),
      membershipRow({
        organizationId: 'org_sso',
        domains: ['sso.example.com'],
        authorityRows: [
          {
            id: 'org_sso',
            domain: 'sso.example.com',
            matchedDomain: 'sso.example.com',
            parentOrganizationId: null,
            workosOrganizationId: null,
          },
        ],
      }),
    ]);

    await expect(resolveAccessibleOrganizationIds(ctx())).resolves.toEqual(['org_open']);
  });

  it('returns no organizations without evaluating policies when memberships are empty', async () => {
    mockLoadEffectiveMembershipSsoRows.mockResolvedValueOnce([]);

    await expect(resolveAccessibleOrganizationIds(ctx())).resolves.toEqual([]);

    expect(mockLoadEffectiveMembershipSsoRows).toHaveBeenCalledTimes(1);
    expect(mockResolveEffectiveOrganizationSsoPoliciesFromRows).not.toHaveBeenCalled();
    expect(mockSelectCallerRoleRows).not.toHaveBeenCalled();
    expect(mockResolveEffectiveOrganizationSsoPolicies).not.toHaveBeenCalled();
  });

  it('fails closed when inline policy evaluation throws', async () => {
    mockLoadEffectiveMembershipSsoRows.mockResolvedValueOnce([
      membershipRow({ organizationId: 'org_sso' }),
    ]);
    mockResolveEffectiveOrganizationSsoPoliciesFromRows.mockRejectedValueOnce(
      new Error('policy unavailable')
    );

    await expect(resolveAccessibleOrganizationIds(ctx())).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  });

  it('treats a deprecated signed organization field as organization-bound for UTS credentials', async () => {
    const boundCtx = ctx({
      userBearerFamily: 'uts',
      userBearerClientId: 'cli',
      utsSignedOrganizationId: 'org-1',
    });

    await expect(resolveSessionTenants(boundCtx, undefined)).resolves.toEqual(['org-1']);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
  });
});
