import { getWorkOsClient } from '@/lib/workos';
import {
  ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES,
  ORGANIZATION_SSO_STATUS_CACHE_TTL_MS,
  getWorkOsOrganizationByExternalId,
  invalidateAllOrganizationSsoStatus,
  invalidateOrganizationSsoStatus,
  readOrganizationSsoStatus,
} from './sso-status';

jest.mock('@/lib/workos');
jest.mock('@workos-inc/node', () => ({
  OrganizationDomainState: { Verified: 'verified', Pending: 'pending' },
}));

const mockGetWorkOsClient = jest.mocked(getWorkOsClient);
const mockGetOrganizationByExternalId = jest.fn();
const mockListConnections = jest.fn();

type WorkosOrganization = NonNullable<
  Awaited<ReturnType<typeof getWorkOsOrganizationByExternalId>>
>;

function workosOrganization(
  id: string,
  domain = 'example.com',
  verified = true
): WorkosOrganization {
  return {
    id,
    name: `WorkOS ${id}`,
    domains: [{ domain, state: verified ? 'verified' : 'pending' }],
  } as unknown as WorkosOrganization;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('readOrganizationSsoStatus', () => {
  beforeEach(() => {
    invalidateAllOrganizationSsoStatus();
    mockGetOrganizationByExternalId.mockReset();
    mockListConnections.mockReset();
    mockListConnections.mockResolvedValue({ data: [{ id: 'connection_1' }] });
    mockGetWorkOsClient.mockReset();
    mockGetWorkOsClient.mockResolvedValue({
      organizations: { getOrganizationByExternalId: mockGetOrganizationByExternalId },
      sso: { listConnections: mockListConnections },
    } as unknown as Awaited<ReturnType<typeof getWorkOsClient>>);
  });

  it('checks connection existence with a single-connection page', async () => {
    mockGetOrganizationByExternalId.mockResolvedValue(workosOrganization('workos_org_1'));

    const result = await readOrganizationSsoStatus('org_1');

    expect(mockListConnections).toHaveBeenCalledWith({
      organizationId: 'workos_org_1',
      limit: 1,
    });
    expect(result).toMatchObject({
      status: { isDomainVerified: true, hasConnection: true, domain: 'example.com' },
    });
  });

  it('caches non-throwing results including false, normalized by organization id', async () => {
    mockGetOrganizationByExternalId.mockResolvedValue(workosOrganization('workos_org_cached'));

    await readOrganizationSsoStatus('  Org-Cached  ');
    await readOrganizationSsoStatus('org-cached');

    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledWith('org-cached');
    expect(mockListConnections).toHaveBeenCalledTimes(1);

    mockGetOrganizationByExternalId.mockResolvedValue(null);
    await expect(readOrganizationSsoStatus('org_missing')).resolves.toBe(false);
    await expect(readOrganizationSsoStatus('org_missing')).resolves.toBe(false);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  it('expires cached entries after the TTL', async () => {
    let now = 10_000;
    mockGetOrganizationByExternalId.mockResolvedValue(workosOrganization('workos_org_ttl'));

    await readOrganizationSsoStatus('org_ttl', { now: () => now });
    now += ORGANIZATION_SSO_STATUS_CACHE_TTL_MS - 1;
    await readOrganizationSsoStatus('org_ttl', { now: () => now });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(1);

    now += 1;
    await readOrganizationSsoStatus('org_ttl', { now: () => now });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry at the bounded cache size', async () => {
    mockGetOrganizationByExternalId.mockImplementation(async (organizationId: string) =>
      workosOrganization(`workos_${organizationId}`)
    );

    const ids = Array.from(
      { length: ORGANIZATION_SSO_STATUS_CACHE_MAX_ENTRIES },
      (_, index) => `org_${index}`
    );
    for (const id of ids) await readOrganizationSsoStatus(id);
    // Refresh the first entry so the second becomes the least recently used.
    await readOrganizationSsoStatus(ids[0]);
    await readOrganizationSsoStatus('org_extra');

    const callsBefore = mockGetOrganizationByExternalId.mock.calls.length;
    await readOrganizationSsoStatus(ids[0]);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(callsBefore);
    await readOrganizationSsoStatus(ids[1]);
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(callsBefore + 1);
  });

  it('coalesces concurrent reads for the same organization', async () => {
    const lookup = deferred<WorkosOrganization>();
    mockGetOrganizationByExternalId.mockReturnValue(lookup.promise);

    const first = readOrganizationSsoStatus('org_concurrent');
    const second = readOrganizationSsoStatus(' Org_Concurrent ');

    lookup.resolve(workosOrganization('workos_org_concurrent'));
    await expect(first).resolves.toMatchObject({
      status: { hasConnection: true, domain: 'example.com' },
    });
    await expect(second).resolves.toMatchObject({
      status: { hasConnection: true, domain: 'example.com' },
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(1);
    expect(mockListConnections).toHaveBeenCalledTimes(1);
  });

  it('does not cache lookup or connection errors', async () => {
    mockGetOrganizationByExternalId.mockRejectedValueOnce(new Error('WorkOS unavailable'));
    await expect(readOrganizationSsoStatus('org_error')).rejects.toThrow('WorkOS unavailable');

    mockGetOrganizationByExternalId.mockResolvedValue(workosOrganization('workos_org_error'));
    await expect(readOrganizationSsoStatus('org_error')).resolves.toMatchObject({
      status: { hasConnection: true },
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);

    invalidateAllOrganizationSsoStatus();
    mockListConnections.mockRejectedValueOnce(new Error('connections unavailable'));
    await expect(readOrganizationSsoStatus('org_error')).rejects.toThrow('connections unavailable');
    await expect(readOrganizationSsoStatus('org_error')).resolves.toMatchObject({
      status: { hasConnection: true },
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(4);
  });

  it('keeps the raw WorkOS organization lookup uncached', async () => {
    mockGetOrganizationByExternalId.mockResolvedValue(workosOrganization('workos_org_raw'));

    await getWorkOsOrganizationByExternalId('org_raw');
    await getWorkOsOrganizationByExternalId('org_raw');

    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);
  });

  it('invalidates one normalized organization and all organizations separately', async () => {
    mockGetOrganizationByExternalId.mockImplementation(async (organizationId: string) =>
      workosOrganization(`workos_${organizationId}`)
    );

    await readOrganizationSsoStatus('org_a');
    await readOrganizationSsoStatus('org_b');
    invalidateOrganizationSsoStatus(' ORG_A ');
    await readOrganizationSsoStatus('org_a');
    await readOrganizationSsoStatus('org_b');
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(3);

    invalidateAllOrganizationSsoStatus();
    await readOrganizationSsoStatus('org_a');
    await readOrganizationSsoStatus('org_b');
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(5);
  });

  it('does not store an in-flight result invalidated before it resolves', async () => {
    const stale = deferred<WorkosOrganization>();
    mockGetOrganizationByExternalId.mockReturnValueOnce(stale.promise);

    const first = readOrganizationSsoStatus('org_stale');
    invalidateOrganizationSsoStatus('org_stale');

    // Resolve the invalidated lookup before any newer read starts: its result
    // must not repopulate the cache.
    stale.resolve(workosOrganization('workos_stale'));
    await expect(first).resolves.toMatchObject({
      workosOrganization: { id: 'workos_stale' },
    });

    mockGetOrganizationByExternalId.mockResolvedValueOnce(workosOrganization('workos_fresh'));
    await expect(readOrganizationSsoStatus('org_stale')).resolves.toMatchObject({
      workosOrganization: { id: 'workos_fresh' },
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(2);

    // A replaced in-flight lookup must not overwrite the newer lookup's result.
    invalidateOrganizationSsoStatus('org_stale');
    const replaced = deferred<WorkosOrganization>();
    mockGetOrganizationByExternalId.mockReturnValueOnce(replaced.promise);
    const staleConcurrent = readOrganizationSsoStatus('org_stale');
    invalidateOrganizationSsoStatus('org_stale');

    mockGetOrganizationByExternalId.mockResolvedValueOnce(workosOrganization('workos_freshest'));
    await expect(readOrganizationSsoStatus('org_stale')).resolves.toMatchObject({
      workosOrganization: { id: 'workos_freshest' },
    });

    replaced.resolve(workosOrganization('workos_replaced'));
    await expect(staleConcurrent).resolves.toMatchObject({
      workosOrganization: { id: 'workos_replaced' },
    });
    await expect(readOrganizationSsoStatus('org_stale')).resolves.toMatchObject({
      workosOrganization: { id: 'workos_freshest' },
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(4);
  });

  it('does not store in-flight results invalidated globally before they resolve', async () => {
    const staleA = deferred<WorkosOrganization>();
    const staleB = deferred<WorkosOrganization>();
    mockGetOrganizationByExternalId
      .mockReturnValueOnce(staleA.promise)
      .mockReturnValueOnce(staleB.promise);

    const firstA = readOrganizationSsoStatus('org_global_a');
    const firstB = readOrganizationSsoStatus('org_global_b');
    invalidateAllOrganizationSsoStatus();

    staleA.resolve(workosOrganization('workos_global_a_stale'));
    staleB.resolve(workosOrganization('workos_global_b_stale'));
    await expect(firstA).resolves.toMatchObject({
      workosOrganization: { id: 'workos_global_a_stale' },
    });
    await expect(firstB).resolves.toMatchObject({
      workosOrganization: { id: 'workos_global_b_stale' },
    });

    mockGetOrganizationByExternalId.mockImplementation(async (organizationId: string) =>
      workosOrganization(`workos_${organizationId}_fresh`)
    );
    await expect(readOrganizationSsoStatus('org_global_a')).resolves.toMatchObject({
      workosOrganization: { id: 'workos_org_global_a_fresh' },
    });
    await expect(readOrganizationSsoStatus('org_global_b')).resolves.toMatchObject({
      workosOrganization: { id: 'workos_org_global_b_fresh' },
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(4);

    // A new read started while an invalidated lookup is still pending must not
    // coalesce onto the stale promise, and the stale resolution must not
    // overwrite the newer cached entry.
    const replaced = deferred<WorkosOrganization>();
    mockGetOrganizationByExternalId.mockReturnValueOnce(replaced.promise);
    const staleRead = readOrganizationSsoStatus('org_global_replaced');
    invalidateAllOrganizationSsoStatus();

    mockGetOrganizationByExternalId.mockResolvedValueOnce(
      workosOrganization('workos_global_replaced_fresh')
    );
    const freshRead = readOrganizationSsoStatus('org_global_replaced');
    expect(freshRead).not.toBe(staleRead);
    await expect(freshRead).resolves.toMatchObject({
      workosOrganization: { id: 'workos_global_replaced_fresh' },
    });

    replaced.resolve(workosOrganization('workos_global_replaced_stale'));
    await expect(staleRead).resolves.toMatchObject({
      workosOrganization: { id: 'workos_global_replaced_stale' },
    });
    await expect(readOrganizationSsoStatus('org_global_replaced')).resolves.toMatchObject({
      workosOrganization: { id: 'workos_global_replaced_fresh' },
    });
    expect(mockGetOrganizationByExternalId).toHaveBeenCalledTimes(6);
  });
});
