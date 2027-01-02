import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isLocalFacadeUrl,
  runtimeCredentialProxyFacadeBaseUrl,
} from '../../runtime-credential-proxy.js';
import type * as RuntimeCredentialProxyModule from '../../runtime-credential-proxy.js';
import {
  clearRuntimeProxyOriginCaches,
  runtimeProxyOriginProof,
} from '../../runtime-credential-proxy-origin.js';
import { parseOrgIdList } from '../../sandbox-id.js';
import type * as SandboxIdModule from '../../sandbox-id.js';
import {
  clearRuntimeProxyOriginGateCaches,
  markRuntimeProxyOriginAllocation,
  runtimeProxyOriginAdmitted,
  runtimeProxyOriginStatus,
} from './runtime-proxy-origin-gate.js';

vi.mock('../../runtime-credential-proxy.js', async importOriginal => {
  const actual = await importOriginal<typeof RuntimeCredentialProxyModule>();
  return {
    ...actual,
    isLocalFacadeUrl: vi.fn(actual.isLocalFacadeUrl),
    runtimeCredentialProxyFacadeBaseUrl: vi.fn(actual.runtimeCredentialProxyFacadeBaseUrl),
  };
});

vi.mock('../../sandbox-id.js', async importOriginal => {
  const actual = await importOriginal<typeof SandboxIdModule>();
  return { ...actual, parseOrgIdList: vi.fn(actual.parseOrgIdList) };
});

const facadeUrlMock = vi.mocked(runtimeCredentialProxyFacadeBaseUrl);
const localFacadeUrlMock = vi.mocked(isLocalFacadeUrl);
const parseOrgIdListMock = vi.mocked(parseOrgIdList);

beforeEach(() => {
  clearRuntimeProxyOriginCaches();
  clearRuntimeProxyOriginGateCaches();
  facadeUrlMock.mockClear();
  localFacadeUrlMock.mockClear();
  parseOrgIdListMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const env = { NEXTAUTH_SECRET: 'origin-gate-secret', RUNTIME_PROXY_ORIGIN_ENFORCE_IDS: '*' };
const owner = { userId: 'user-1', orgId: 'org-1' };

function memoryStorage() {
  const values = new Map<string, unknown>();
  return {
    get: (key: string) => values.get(key),
    put: (key: string, value: unknown) => void values.set(key, value),
    delete: (key: string) => values.delete(key),
  };
}

describe('runtimeProxyOriginAdmitted', () => {
  it.each([
    ['cloudflare-containers', false],
    ['vercel', false],
    ['aws-ec2', true],
    ['cloudflare', false],
  ] as const)(
    'checks %s egress capability under wildcard enforcement',
    async (provider, allowed) => {
      const storage = memoryStorage();
      markRuntimeProxyOriginAllocation(storage, 'alloc-1');
      expect(
        await runtimeProxyOriginAdmitted({
          storage,
          env,
          owner,
          provider,
          allocationId: 'alloc-1',
          outboundId: 'egress-1',
          presented: undefined,
        })
      ).toBe(allowed);
    }
  );

  it.each(['vercel', 'cloudflare'] as const)(
    'refuses retired %s outside the enforcement cohort',
    async provider => {
      expect(
        await runtimeProxyOriginAdmitted({
          storage: memoryStorage(),
          env: { ...env, RUNTIME_PROXY_ORIGIN_ENFORCE_IDS: undefined },
          owner,
          provider,
          allocationId: 'alloc-1',
          outboundId: 'egress-1',
          presented: undefined,
        })
      ).toBe(false);
    }
  );

  it('requires this egress proof for an allocation that started with origin proofs', async () => {
    const storage = memoryStorage();
    markRuntimeProxyOriginAllocation(storage, 'alloc-1');
    const proof = await runtimeProxyOriginProof(env, 'egress-1');
    const other = await runtimeProxyOriginProof(env, 'egress-2');
    const admitted = (presented: string | undefined) =>
      runtimeProxyOriginAdmitted({
        storage,
        env,
        owner,
        provider: 'cloudflare-containers',
        allocationId: 'alloc-1',
        outboundId: 'egress-1',
        presented,
      });
    expect(await admitted(proof ?? undefined)).toBe(true);
    expect(await admitted(other ?? undefined)).toBe(false);
    expect(await admitted(undefined)).toBe(false);
    expect(await admitted('')).toBe(false);
  });

  it('exempts allocations without platform egress or from before origin proofs', async () => {
    const storage = memoryStorage();
    const check = (allocationId: string, outboundId: string | null) =>
      runtimeProxyOriginAdmitted({
        storage,
        env,
        owner,
        provider: 'cloudflare-containers',
        allocationId,
        outboundId,
        presented: undefined,
      });
    expect(await check('alloc-1', 'egress-1')).toBe(true);
    markRuntimeProxyOriginAllocation(storage, 'alloc-2');
    expect(await check('alloc-1', 'egress-1')).toBe(true);
    expect(await check('alloc-2', null)).toBe(true);
    expect(await check('alloc-2', 'egress-1')).toBe(false);
    markRuntimeProxyOriginAllocation(storage, null);
    expect(await check('alloc-2', 'egress-1')).toBe(true);
  });

  it('exempts a local development facade, which container egress does not intercept', async () => {
    const storage = memoryStorage();
    markRuntimeProxyOriginAllocation(storage, 'alloc-1');
    const check = (workerUrl: string) =>
      runtimeProxyOriginAdmitted({
        storage,
        env: { ...env, WORKER_URL: workerUrl },
        owner,
        provider: 'cloudflare-containers',
        allocationId: 'alloc-1',
        outboundId: 'egress-1',
        presented: undefined,
      });
    expect(await check('http://host.docker.internal:8794')).toBe(true);
    expect(await check('http://localhost:8794')).toBe(true);
    expect(await check('http://127.0.0.1:8794')).toBe(true);
    expect(await check('https://host.docker.internal')).toBe(false);
    expect(await check('https://localhost:8794')).toBe(false);
    expect(await check('https://127.0.0.1:8794')).toBe(false);
    expect(await check('https://cloud-agent.example.com')).toBe(false);
  });

  it('requires a proof only from an owner or paying organization in the enforcement list', async () => {
    const storage = memoryStorage();
    markRuntimeProxyOriginAllocation(storage, 'alloc-1');
    const check = (ids: string | undefined, candidate: { userId?: string; orgId?: string }) =>
      runtimeProxyOriginAdmitted({
        storage,
        env: { ...env, RUNTIME_PROXY_ORIGIN_ENFORCE_IDS: ids },
        owner: candidate,
        provider: 'cloudflare-containers',
        allocationId: 'alloc-1',
        outboundId: 'egress-1',
        presented: undefined,
      });
    expect(await check(undefined, owner)).toBe(true);
    expect(await check(' , ', owner)).toBe(true);
    expect(await check('user-2,org-2', owner)).toBe(true);
    expect(await check('user-2, user-1', owner)).toBe(false);
    expect(await check('org-1', owner)).toBe(false);
    expect(await check('org-1', { userId: 'user-1' })).toBe(true);
    expect(await check('*', {})).toBe(false);
  });
});

it('verifies only a matching proof on a marked allocation with proof-adding egress', async () => {
  const storage = memoryStorage();
  const proof = await runtimeProxyOriginProof(env, 'egress-1');
  const other = await runtimeProxyOriginProof(env, 'egress-2');
  const input = {
    storage,
    env: { NEXTAUTH_SECRET: env.NEXTAUTH_SECRET, WORKER_URL: 'http://localhost:8794' },
    owner,
    provider: 'cloudflare-containers' as const,
    allocationId: 'alloc-1',
    outboundId: 'egress-1',
    presented: proof ?? undefined,
  };
  expect(await runtimeProxyOriginStatus(input)).toBe('allocation_unmarked');
  markRuntimeProxyOriginAllocation(storage, input.allocationId);
  expect(await runtimeProxyOriginStatus(input)).toBe('verified');
  expect(await runtimeProxyOriginStatus({ ...input, provider: 'aws-ec2' })).toBe(
    'unsupported_provider'
  );
  expect(await runtimeProxyOriginStatus({ ...input, outboundId: null })).toBe(
    'outbound_unavailable'
  );
  expect(await runtimeProxyOriginStatus({ ...input, presented: undefined })).toBe('proof_missing');
  expect(await runtimeProxyOriginStatus({ ...input, presented: other ?? undefined })).toBe(
    'proof_mismatch'
  );
});

describe('runtime proxy origin gate enforcement caches', () => {
  function admittedChecker(
    ids: string | undefined,
    candidate: { userId?: string; orgId?: string }
  ) {
    const storage = memoryStorage();
    markRuntimeProxyOriginAllocation(storage, 'alloc-1');
    return runtimeProxyOriginAdmitted({
      storage,
      env: { ...env, RUNTIME_PROXY_ORIGIN_ENFORCE_IDS: ids },
      owner: candidate,
      provider: 'cloudflare-containers',
      allocationId: 'alloc-1',
      outboundId: 'egress-1',
      presented: 'A'.repeat(43),
    });
  }

  it('parses the enforcement list once and checks both owner ids against it', async () => {
    const ids = 'user-2,user-1,org-2';

    expect(await admittedChecker(ids, { userId: 'user-1' })).toBe(false);
    expect(await admittedChecker(ids, { orgId: 'org-2' })).toBe(false);
    expect(await admittedChecker(ids, { userId: 'other', orgId: 'other' })).toBe(true);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(1);
  });

  it('skips parsing for undefined and empty lists and caches whitespace-only lists', async () => {
    expect(await admittedChecker(undefined, owner)).toBe(true);
    expect(await admittedChecker('', owner)).toBe(true);
    expect(parseOrgIdListMock).not.toHaveBeenCalled();

    expect(await admittedChecker(' , ', owner)).toBe(true);
    expect(await admittedChecker(' , ', owner)).toBe(true);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(1);
  });

  it('reparses when the enforcement list changes or the cache is invalidated', async () => {
    expect(await admittedChecker('user-1', owner)).toBe(false);
    expect(await admittedChecker('user-1', owner)).toBe(false);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(1);

    expect(await admittedChecker('org-1', owner)).toBe(false);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(2);

    clearRuntimeProxyOriginGateCaches();
    expect(await admittedChecker('org-1', owner)).toBe(false);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(3);
  });

  it('expires cached enforcement lists after their TTL', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    await admittedChecker('user-1', owner);
    await admittedChecker('user-1', owner);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(1);

    now += 6 * 60 * 1000;
    await admittedChecker('user-1', owner);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used enforcement list at the bound', async () => {
    const check = (n: number) => admittedChecker(`user-${n}`, { userId: 'unmatched' });

    for (let n = 0; n < 16; n++) await check(n);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(16);

    await check(0);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(16);
    await check(16);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(17);

    await check(0);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(17);
    await check(1);
    expect(parseOrgIdListMock).toHaveBeenCalledTimes(18);
  });

  it('reuses the cached facade descriptor for local facade checks', async () => {
    const storage = memoryStorage();
    markRuntimeProxyOriginAllocation(storage, 'alloc-1');
    const facadeUrl = 'http://example.test:8794';
    facadeUrlMock.mockImplementationOnce(url => url);
    facadeUrlMock.mockImplementationOnce(url => url);
    localFacadeUrlMock.mockImplementationOnce(() => true);
    localFacadeUrlMock.mockImplementationOnce(() => true);
    const check = () =>
      runtimeProxyOriginAdmitted({
        storage,
        env: { ...env, WORKER_URL: facadeUrl },
        owner,
        provider: 'cloudflare-containers',
        allocationId: 'alloc-1',
        outboundId: 'egress-1',
        presented: undefined,
      });

    expect(await check()).toBe(true);
    expect(await check()).toBe(true);
    expect(facadeUrlMock).toHaveBeenCalledTimes(1);

    clearRuntimeProxyOriginCaches();
    expect(await check()).toBe(true);
    expect(facadeUrlMock).toHaveBeenCalledTimes(2);
  });
});

describe('runtimeProxyOriginStatus strict gate', () => {
  it('requires this egress proof whatever the rollout list says', async () => {
    const storage = memoryStorage();
    markRuntimeProxyOriginAllocation(storage, 'alloc-1');
    const proof = await runtimeProxyOriginProof(env, 'egress-1');
    const check = (presented: string | undefined, enforceIds: string | undefined) =>
      runtimeProxyOriginStatus({
        storage,
        env: { ...env, RUNTIME_PROXY_ORIGIN_ENFORCE_IDS: enforceIds },
        owner,
        provider: 'cloudflare-containers',
        allocationId: 'alloc-1',
        outboundId: 'egress-1',
        presented,
      });
    expect(await check(undefined, undefined)).toBe('proof_missing');
    expect(await check(undefined, '')).toBe('proof_missing');
    expect(await check('A'.repeat(43), undefined)).toBe('proof_mismatch');
    expect(await check(proof ?? undefined, undefined)).toBe('verified');
    expect(await check(proof ?? undefined, '')).toBe('verified');
  });

  it('fails closed for an unsupported provider, an unmarked allocation or no egress id', async () => {
    const storage = memoryStorage();
    markRuntimeProxyOriginAllocation(storage, 'alloc-1');
    const check = (input: {
      provider: 'cloudflare-containers' | 'vercel' | 'aws-ec2';
      allocationId: string;
      outboundId: string | null;
    }) =>
      runtimeProxyOriginStatus({
        storage,
        env,
        owner,
        provider: input.provider,
        allocationId: input.allocationId,
        outboundId: input.outboundId,
        presented: 'A'.repeat(43),
      });
    expect(
      await check({ provider: 'aws-ec2', allocationId: 'alloc-1', outboundId: 'egress-1' })
    ).toBe('unsupported_provider');
    expect(
      await check({ provider: 'vercel', allocationId: 'alloc-1', outboundId: 'egress-1' })
    ).toBe('provider_retired');
    expect(
      await check({
        provider: 'cloudflare-containers',
        allocationId: 'alloc-2',
        outboundId: 'egress-1',
      })
    ).toBe('allocation_unmarked');
    expect(
      await check({ provider: 'cloudflare-containers', allocationId: 'alloc-1', outboundId: null })
    ).toBe('outbound_unavailable');
  });
});
