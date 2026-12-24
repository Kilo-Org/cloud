jest.mock('@/lib/workos', () => ({
  getWorkOsClient: jest.fn(),
}));

jest.mock('@workos-inc/node', () => ({
  OrganizationDomainState: {
    Verified: 'verified',
    Pending: 'pending',
    Unverified: 'unverified',
  },
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import { getWorkOsClient } from '@/lib/workos';
import {
  ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES,
  ORGANIZATION_SSO_STATUS_CACHE_TTL_MS,
  invalidateAllOrganizationSsoStatusCache,
  invalidateOrganizationSsoStatusCache,
  readOrganizationSsoStatus,
} from './sso-status';

const mockGetWorkOsClient = jest.mocked(getWorkOsClient);

const workos = {
  organizations: {
    getOrganizationByExternalId: jest.fn(),
  },
  sso: {
    listConnections: jest.fn(),
  },
};

function workosOrganization(id = 'workos_org_1') {
  return {
    id,
    name: `Organization ${id}`,
    domains: [
      {
        domain: 'example.test',
        state: 'verified',
      },
    ],
  } as never;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('readOrganizationSsoStatus', () => {
  beforeEach(() => {
    invalidateAllOrganizationSsoStatusCache();
    mockGetWorkOsClient.mockReset();
    mockGetWorkOsClient.mockResolvedValue(workos as never);
    workos.organizations.getOrganizationByExternalId.mockReset();
    workos.sso.listConnections.mockReset();
    workos.sso.listConnections.mockResolvedValue({ data: [{ id: 'connection_1' }] });
  });

  test('asks WorkOS for at most one SSO connection', async () => {
    workos.organizations.getOrganizationByExternalId.mockResolvedValue(workosOrganization());

    const result = await readOrganizationSsoStatus('org-1');

    expect(workos.sso.listConnections).toHaveBeenCalledWith({
      organizationId: 'workos_org_1',
      limit: 1,
    });
    expect(result).toMatchObject({ status: { hasConnection: true } });
  });

  test('reports no connection when WorkOS returns an empty connection list', async () => {
    workos.organizations.getOrganizationByExternalId.mockResolvedValue(workosOrganization());
    workos.sso.listConnections.mockResolvedValue({ data: [] });

    const result = await readOrganizationSsoStatus('org-1');

    expect(result).toMatchObject({ status: { hasConnection: false } });
    expect(workos.sso.listConnections).toHaveBeenCalledWith({
      organizationId: 'workos_org_1',
      limit: 1,
    });
  });

  test('caches positive results by normalized organization id until the TTL expires', async () => {
    workos.organizations.getOrganizationByExternalId.mockResolvedValue(workosOrganization());
    let now = 1_000;
    const options = { now: () => now };

    const first = await readOrganizationSsoStatus('ORG-1', options);
    const second = await readOrganizationSsoStatus(' org-1 ', options);

    expect(second).toBe(first);
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(workos.sso.listConnections).toHaveBeenCalledTimes(1);

    now += ORGANIZATION_SSO_STATUS_CACHE_TTL_MS - 1;
    await readOrganizationSsoStatus('org-1', options);
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);

    now += 1;
    await readOrganizationSsoStatus('org-1', options);
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);
    expect(workos.sso.listConnections).toHaveBeenCalledTimes(2);
  });

  test('caches negative results until the TTL expires', async () => {
    workos.organizations.getOrganizationByExternalId.mockResolvedValue(null);
    let now = 1_000;
    const options = { now: () => now };

    await expect(readOrganizationSsoStatus('missing-org', options)).resolves.toBe(false);
    await expect(readOrganizationSsoStatus('missing-org', options)).resolves.toBe(false);
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(workos.sso.listConnections).not.toHaveBeenCalled();

    now += ORGANIZATION_SSO_STATUS_CACHE_TTL_MS;
    await expect(readOrganizationSsoStatus('missing-org', options)).resolves.toBe(false);
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  test('does not cache WorkOS errors so the next read retries', async () => {
    workos.organizations.getOrganizationByExternalId
      .mockRejectedValueOnce(new Error('WorkOS is unavailable'))
      .mockResolvedValue(workosOrganization());

    await expect(readOrganizationSsoStatus('org-1')).rejects.toThrow('WorkOS is unavailable');
    await expect(readOrganizationSsoStatus('org-1')).resolves.toMatchObject({
      status: { hasConnection: true },
    });

    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  test('coalesces concurrent reads for the same organization', async () => {
    const lookup = deferred<ReturnType<typeof workosOrganization>>();
    workos.organizations.getOrganizationByExternalId.mockReturnValue(lookup.promise);

    const first = readOrganizationSsoStatus('org-1');
    const second = readOrganizationSsoStatus('org-1');

    await Promise.resolve();
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);

    lookup.resolve(workosOrganization());
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(secondResult).toBe(firstResult);
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(workos.sso.listConnections).toHaveBeenCalledTimes(1);
  });

  test('prevents an in-flight read from caching stale data after invalidation', async () => {
    const staleLookup = deferred<ReturnType<typeof workosOrganization>>();
    workos.organizations.getOrganizationByExternalId.mockReturnValueOnce(staleLookup.promise);

    const staleRead = readOrganizationSsoStatus('org-1');
    invalidateOrganizationSsoStatusCache('ORG-1');

    workos.organizations.getOrganizationByExternalId.mockResolvedValueOnce(
      workosOrganization('workos_org_fresh')
    );
    const freshResult = await readOrganizationSsoStatus('org-1');
    expect(freshResult).toMatchObject({
      workosOrganization: { id: 'workos_org_fresh' },
    });
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);

    staleLookup.resolve(workosOrganization('workos_org_stale'));
    const staleResult = await staleRead;
    expect(staleResult).toMatchObject({
      workosOrganization: { id: 'workos_org_stale' },
    });

    const cached = await readOrganizationSsoStatus('org-1');
    expect(cached).toMatchObject({
      workosOrganization: { id: 'workos_org_fresh' },
    });
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  test('evicts the least recently used organization beyond the cache bound', async () => {
    workos.organizations.getOrganizationByExternalId.mockImplementation(
      async (organizationId: string) => workosOrganization(`workos_${organizationId}`)
    );
    const now = () => 1_000;
    const max = ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES;

    for (let index = 0; index < max; index += 1) {
      await readOrganizationSsoStatus(`org-${index}`, { now });
    }
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(max);

    // Touch the oldest entry so the next insertion evicts org-1 instead.
    await readOrganizationSsoStatus('org-0', { now });
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(max);

    await readOrganizationSsoStatus('org-extra', { now });
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(max + 1);

    await readOrganizationSsoStatus('org-0', { now });
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(max + 1);

    await readOrganizationSsoStatus('org-1', { now });
    expect(workos.organizations.getOrganizationByExternalId).toHaveBeenCalledTimes(max + 2);
  });
});
