import { OrganizationDomainState, type WorkOS } from '@workos-inc/node';
import { beforeEach, describe, expect, test } from '@jest/globals';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getWorkOsClient } from '@/lib/workos';
import {
  lookupLiveSso,
  lookupRequiredSso,
  lookupSso,
  lookupWorkosConnection,
} from './workos-authority';

jest.mock('@/lib/workos', () => ({ getWorkOsClient: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));

const mockGetOrganizationByExternalId = jest.fn<Promise<unknown>, unknown[]>();
const mockGetConnection = jest.fn<Promise<Connection | null>, [string]>();
const mockListConnections = jest.fn<
  Promise<{ data: Connection[]; listMetadata: { after?: string } }>,
  [{ organizationId: string; limit: number; after?: string }]
>();
const workos = {
  organizations: { getOrganizationByExternalId: mockGetOrganizationByExternalId },
  sso: { getConnection: mockGetConnection, listConnections: mockListConnections },
} as unknown as WorkOS;

type Connection = { id: string; state: string; organizationId: string };

function providerPages(connections: readonly Connection[]) {
  mockListConnections.mockImplementation(
    async (input: { organizationId: string; limit: number; after?: string }) => {
      const start = input.after === undefined ? 0 : Number.parseInt(input.after, 10);
      const data = connections.slice(start, start + input.limit);
      const next = start + data.length;
      return { data, listMetadata: next < connections.length ? { after: String(next) } : {} };
    }
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getWorkOsClient).mockResolvedValue(workos);
  mockGetOrganizationByExternalId.mockResolvedValue({
    id: 'org_workos',
    externalId: 'app-org',
    domains: [
      { domain: 'ACME.com', state: OrganizationDomainState.Verified },
      { domain: 'pending.example', state: 'pending' },
    ],
  });
});

describe('lookupSso', () => {
  test('answers every active connection across pages, however many inactive ones precede it', async () => {
    const connections: Connection[] = [
      ...Array.from({ length: 110 }, (_value, index) => ({
        id: `conn_inactive_${String(index).padStart(3, '0')}`,
        state: 'inactive',
        organizationId: 'org_workos',
      })),
      { id: 'conn_active_b', state: 'active', organizationId: 'org_workos' },
      { id: 'conn_active_a', state: 'active', organizationId: 'org_workos' },
    ];
    providerPages(connections);

    await expect(lookupSso('app-org')).resolves.toEqual({
      id: 'org_workos',
      connectionIds: ['conn_active_a', 'conn_active_b'],
      verifiedDomains: ['acme.com'],
    });
    expect(mockListConnections.mock.calls.length).toBeGreaterThan(1);
    expect(mockListConnections).toHaveBeenLastCalledWith({
      organizationId: 'org_workos',
      limit: 100,
      after: '100',
    });
  });

  test('never answers with another organization’s connection, even on a later page', async () => {
    providerPages([
      { id: 'conn_other_org', state: 'active', organizationId: 'org_other' },
      ...Array.from({ length: 99 }, (_value, index) => ({
        id: `conn_inactive_${String(index).padStart(3, '0')}`,
        state: 'inactive',
        organizationId: 'org_workos',
      })),
      { id: 'conn_own', state: 'active', organizationId: 'org_workos' },
    ]);

    await expect(lookupSso('app-org')).resolves.toEqual({
      id: 'org_workos',
      connectionIds: ['conn_own'],
      verifiedDomains: ['acme.com'],
    });
  });

  test('a provider that repeats a cursor stays a retryable failure', async () => {
    mockListConnections.mockResolvedValue({
      data: [{ id: 'conn_active', state: 'active', organizationId: 'org_workos' }],
      listMetadata: { after: 'same-cursor' },
    });

    await expect(lookupSso('app-org')).rejects.toThrow(
      'WorkOS connection pagination repeated a cursor'
    );
  });

  test('a provider beyond the page cap stays a retryable failure', async () => {
    mockListConnections.mockImplementation(async (input: { after?: string }) => ({
      data: [],
      listMetadata: { after: String(Number(input.after ?? '0') + 1) },
    }));

    await expect(lookupSso('app-org')).rejects.toThrow('Too many WorkOS connection pages');
    expect(mockListConnections).toHaveBeenCalledTimes(10);
  });
});

describe('lookupLiveSso', () => {
  test('refuses only once the active set is past the limit, across pages', async () => {
    providerPages([
      ...Array.from({ length: 100 }, (_value, index) => ({
        id: `conn_inactive_${String(index).padStart(3, '0')}`,
        state: 'inactive',
        organizationId: 'org_workos',
      })),
      { id: 'conn_active_a', state: 'active', organizationId: 'org_workos' },
      { id: 'conn_active_b', state: 'active', organizationId: 'org_workos' },
      { id: 'conn_active_c', state: 'active', organizationId: 'org_workos' },
    ]);

    await expect(lookupLiveSso('app-org', 2)).resolves.toEqual({
      status: 'too_many_connections',
    });
    await expect(lookupLiveSso('app-org', 3)).resolves.toEqual({
      status: 'ok',
      authority: {
        id: 'org_workos',
        connectionIds: ['conn_active_a', 'conn_active_b', 'conn_active_c'],
        verifiedDomains: ['acme.com'],
      },
    });
  });
});

describe('lookupRequiredSso', () => {
  test('shares one effective policy read per request and canonical organization', async () => {
    jest.mocked(resolveEffectiveOrganizationSsoPolicy).mockResolvedValue({
      status: 'required',
      sourceOrganizationId: 'app-org',
    } as never);
    providerPages([{ id: 'conn_a', state: 'active', organizationId: 'org_workos' }]);
    const headers = new Headers();

    await expect(lookupRequiredSso('APP-ORG', headers)).resolves.toEqual({
      id: 'org_workos',
      connectionIds: ['conn_a'],
      verifiedDomains: ['acme.com'],
    });
    await expect(lookupRequiredSso('app-org', headers)).resolves.toEqual({
      id: 'org_workos',
      connectionIds: ['conn_a'],
      verifiedDomains: ['acme.com'],
    });
    expect(resolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledTimes(1);
    expect(resolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledWith('app-org');
  });

  test('does not cache a failed effective policy read for the request', async () => {
    jest
      .mocked(resolveEffectiveOrganizationSsoPolicy)
      .mockRejectedValueOnce(new Error('policy unavailable'))
      .mockResolvedValue({ status: 'not_required' } as never);
    providerPages([{ id: 'conn_a', state: 'active', organizationId: 'org_workos' }]);
    const headers = new Headers();

    await expect(lookupRequiredSso('app-org', headers)).rejects.toThrow('policy unavailable');
    await expect(lookupRequiredSso('app-org', headers)).resolves.toBeNull();
    expect(resolveEffectiveOrganizationSsoPolicy).toHaveBeenCalledTimes(2);
  });
});

describe('lookupWorkosConnection', () => {
  test('canonicalizes unicode verified domains to their A-label', async () => {
    mockGetOrganizationByExternalId.mockResolvedValue({
      id: 'org_workos',
      externalId: 'app-org',
      domains: [{ domain: 'MÜNCHEN.de', state: OrganizationDomainState.Verified }],
    });
    mockGetConnection.mockResolvedValue({
      id: 'conn_target',
      state: 'active',
      organizationId: 'org_workos',
    });

    await expect(lookupWorkosConnection('app-org', 'conn_target')).resolves.toEqual({
      id: 'org_workos',
      connectionIds: ['conn_target'],
      verifiedDomains: ['xn--mnchen-3ya.de'],
    });
  });

  test('verifies a single active connection directly without paging listConnections', async () => {
    mockGetConnection.mockResolvedValue({
      id: 'conn_target',
      state: 'active',
      organizationId: 'org_workos',
    });
    await expect(lookupWorkosConnection('app-org', 'conn_target')).resolves.toEqual({
      id: 'org_workos',
      connectionIds: ['conn_target'],
      verifiedDomains: ['acme.com'],
    });
    expect(mockListConnections).not.toHaveBeenCalled();
  });

  test('returns empty connectionIds when the connection is inactive or belongs to another org', async () => {
    mockGetConnection.mockResolvedValue({
      id: 'conn_other',
      state: 'active',
      organizationId: 'org_different',
    });
    await expect(lookupWorkosConnection('app-org', 'conn_other')).resolves.toEqual({
      id: 'org_workos',
      connectionIds: [],
      verifiedDomains: ['acme.com'],
    });
  });
});
