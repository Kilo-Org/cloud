import { getWorkOSOrganization } from '@/lib/user';
import {
  SSO_DISCOVERY_WORKOS_FALLBACK_MAX_ENTRIES,
  SSO_DISCOVERY_WORKOS_FALLBACK_TTL_MS,
  invalidateAllSsoDiscoveryWorkosFallback,
  invalidateSsoDiscoveryWorkosFallbackDomain,
  resolveSsoDiscoveryWorkosOrganization,
} from './sso-discovery-workos-fallback';

jest.mock('@/lib/user');

const mockGetWorkOSOrganization = jest.mocked(getWorkOSOrganization);

type WorkosOrganization = Awaited<ReturnType<typeof getWorkOSOrganization>>;

function organization(id: string): WorkosOrganization {
  return { id } as WorkosOrganization;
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

describe('resolveSsoDiscoveryWorkosOrganization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateAllSsoDiscoveryWorkosFallback();
  });

  it('caches positive lookups by normalized domain and expires them after the TTL', async () => {
    let now = 1_000_000;
    mockGetWorkOSOrganization.mockResolvedValue(organization('workos-org-1'));

    await expect(
      resolveSsoDiscoveryWorkosOrganization(' Example.COM ', { now: () => now })
    ).resolves.toEqual({ id: 'workos-org-1' });
    now += SSO_DISCOVERY_WORKOS_FALLBACK_TTL_MS - 1;
    await expect(
      resolveSsoDiscoveryWorkosOrganization('example.com', { now: () => now })
    ).resolves.toEqual({ id: 'workos-org-1' });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(
      resolveSsoDiscoveryWorkosOrganization('example.com', { now: () => now })
    ).resolves.toEqual({ id: 'workos-org-1' });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry at the bounded cache size', async () => {
    const now = () => 1_000_000;
    mockGetWorkOSOrganization.mockImplementation(async domain => organization(`workos-${domain}`));

    for (let index = 0; index < SSO_DISCOVERY_WORKOS_FALLBACK_MAX_ENTRIES; index += 1) {
      await resolveSsoDiscoveryWorkosOrganization(`domain-${index}.example.com`, { now });
    }

    await resolveSsoDiscoveryWorkosOrganization('domain-0.example.com', { now });
    await resolveSsoDiscoveryWorkosOrganization('overflow.example.com', { now });

    await resolveSsoDiscoveryWorkosOrganization('domain-0.example.com', { now });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(
      SSO_DISCOVERY_WORKOS_FALLBACK_MAX_ENTRIES + 1
    );

    await resolveSsoDiscoveryWorkosOrganization('domain-1.example.com', { now });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(
      SSO_DISCOVERY_WORKOS_FALLBACK_MAX_ENTRIES + 2
    );
  });

  it('canonicalizes IDN domains in lookup keys and invalidations', async () => {
    const now = () => 1_000_000;
    mockGetWorkOSOrganization.mockResolvedValue(organization('workos-org-idn'));

    await expect(resolveSsoDiscoveryWorkosOrganization('München.Test', { now })).resolves.toEqual({
      id: 'workos-org-idn',
    });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledWith('xn--mnchen-3ya.test');

    await expect(
      resolveSsoDiscoveryWorkosOrganization('xn--mnchen-3ya.test', { now })
    ).resolves.toEqual({ id: 'workos-org-idn' });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(1);

    invalidateSsoDiscoveryWorkosFallbackDomain('münchen.test');
    await expect(
      resolveSsoDiscoveryWorkosOrganization('xn--mnchen-3ya.test', { now })
    ).resolves.toEqual({ id: 'workos-org-idn' });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent lookups for the same domain', async () => {
    const pending = deferred<WorkosOrganization>();
    mockGetWorkOSOrganization.mockReturnValue(pending.promise);

    const first = resolveSsoDiscoveryWorkosOrganization('example.com');
    const second = resolveSsoDiscoveryWorkosOrganization('EXAMPLE.com');
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(1);

    pending.resolve(organization('workos-org-1'));
    await expect(first).resolves.toEqual({ id: 'workos-org-1' });
    await expect(second).resolves.toEqual({ id: 'workos-org-1' });
  });

  it('does not cache null or failed lookups', async () => {
    mockGetWorkOSOrganization.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(resolveSsoDiscoveryWorkosOrganization('example.com')).resolves.toBeNull();
    await expect(resolveSsoDiscoveryWorkosOrganization('example.com')).resolves.toBeNull();
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(2);

    mockGetWorkOSOrganization.mockRejectedValue(new Error('upstream unavailable'));
    await expect(resolveSsoDiscoveryWorkosOrganization('example.com')).rejects.toThrow(
      'upstream unavailable'
    );
    await expect(resolveSsoDiscoveryWorkosOrganization('example.com')).rejects.toThrow(
      'upstream unavailable'
    );
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(4);
  });

  it('fails a lookup that exceeds its bounded timeout', async () => {
    jest.useFakeTimers();
    try {
      mockGetWorkOSOrganization.mockReturnValue(new Promise(() => undefined));
      const pending = resolveSsoDiscoveryWorkosOrganization('example.com', { timeoutMs: 50 });
      const assertion = expect(pending).rejects.toThrow('timed out');

      await jest.advanceTimersByTimeAsync(50);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it('invalidates a single domain and a global invalidation clears every domain', async () => {
    mockGetWorkOSOrganization.mockImplementation(async domain => organization(`workos-${domain}`));

    await resolveSsoDiscoveryWorkosOrganization('a.example.com');
    await resolveSsoDiscoveryWorkosOrganization('b.example.com');
    invalidateSsoDiscoveryWorkosFallbackDomain('a.example.com');

    await resolveSsoDiscoveryWorkosOrganization('a.example.com');
    await resolveSsoDiscoveryWorkosOrganization('b.example.com');
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(3);

    invalidateAllSsoDiscoveryWorkosFallback();
    await resolveSsoDiscoveryWorkosOrganization('b.example.com');
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(4);
  });

  it('drops an in-flight result invalidated before it resolves', async () => {
    const stale = deferred<WorkosOrganization>();
    const fresh = deferred<WorkosOrganization>();
    mockGetWorkOSOrganization.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

    const staleLookup = resolveSsoDiscoveryWorkosOrganization('example.com');
    await Promise.resolve();
    invalidateSsoDiscoveryWorkosFallbackDomain('example.com');

    const freshLookup = resolveSsoDiscoveryWorkosOrganization('example.com');
    await Promise.resolve();
    fresh.resolve(organization('workos-org-fresh'));
    await expect(freshLookup).resolves.toEqual({ id: 'workos-org-fresh' });

    stale.resolve(organization('workos-org-stale'));
    await expect(staleLookup).resolves.toEqual({ id: 'workos-org-stale' });

    await expect(resolveSsoDiscoveryWorkosOrganization('example.com')).resolves.toEqual({
      id: 'workos-org-fresh',
    });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(2);
  });
});
