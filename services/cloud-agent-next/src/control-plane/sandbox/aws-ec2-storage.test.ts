import { afterEach, describe, expect, it, vi } from 'vitest';
import { awsEc2ByocConfigurationSchema } from '@kilocode/worker-utils/aws-ec2';
import type { AwsEc2Workspace } from '../../sandbox-control/aws-ec2-lifecycle.js';
import {
  AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES,
  AWS_EC2_WORKSPACE_CACHE_TTL_MS,
  awsEc2WorkspaceStorage,
  invalidateAwsEc2WorkspaceCache,
  readAwsEc2EgressWorkspace,
} from './aws-ec2-storage.js';
import { initializeStorage, type StorageInitOwners } from './storage-init.js';
import { CONTROL_PLANE_STORAGE_GENERATION_KEY } from '../storage-generation.js';

vi.mock('./sandbox-alarm.js', () => ({ armSandboxAlarmOnColdStart: vi.fn(async () => {}) }));
vi.mock('drizzle-orm/durable-sqlite/migrator', () => ({ migrate: vi.fn(async () => {}) }));

const WORKSPACE_KEY = 'aws-ec2-workspace';

const config = awsEc2ByocConfigurationSchema.parse({
  region: 'us-east-1',
  roleArn: 'arn:aws:iam::123456789012:role/customer',
  externalId: '00000000000000000000000000000001',
  stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/customer/12345678-abcd',
  bucket: 'sandbox-bucket',
  templateVersion: 1,
  subnetId: 'subnet-0123456789abcdef0',
  securityGroupId: 'sg-0123456789abcdef0',
  imageId: 'ami-0123456789abcdef0',
  launchTemplateId: 'lt-0123456789abcdef0',
  launchTemplateVersion: 4,
  installation: '00000000-0000-4000-8000-000000000004',
});

const REF =
  'aws-ec2/sbx_test/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000003';

function workspace(overrides: Partial<AwsEc2Workspace> = {}): AwsEc2Workspace {
  return {
    sandboxId: 'sbx_test',
    config,
    generation: '00000000-0000-4000-8000-000000000001',
    createdForAllocation: '00000000-0000-4000-8000-000000000002',
    phase: 'active',
    allocation: { id: '00000000-0000-4000-8000-000000000003', startedAt: 1 },
    ...overrides,
  };
}

type Storage = Parameters<typeof readAwsEc2EgressWorkspace>[0];

function createStorage(initial?: unknown, options: { kv?: boolean } = {}) {
  const kvStore = new Map<string, unknown>();
  if (initial !== undefined) kvStore.set(WORKSPACE_KEY, initial);
  const tx = {
    get: async (key: string) => kvStore.get(key),
    put: async (key: string, value: unknown) => {
      kvStore.set(key, value);
    },
    delete: async (key: string) => kvStore.delete(key),
  };
  const kv = {
    get: (key: string) => kvStore.get(key),
    put: (key: string, value: unknown) => {
      kvStore.set(key, value);
    },
    delete: (key: string) => kvStore.delete(key),
    list: () => kvStore.entries(),
  };
  const get = vi.fn(async (key: string) => {
    return kvStore.get(key);
  });
  const transaction = vi.fn(async (run: (target: typeof tx) => unknown) => run(tx));
  const storage = {
    ...(options.kv === false ? {} : { kv }),
    get,
    transaction,
    delete: async (key: string) => kvStore.delete(key),
    put: async (key: string, value: unknown) => {
      kvStore.set(key, value);
    },
    list: async (options?: { prefix?: string }) =>
      [...kvStore.entries()].filter(([key]) => !options?.prefix || key.startsWith(options.prefix)),
    deleteAll: async () => {
      kvStore.clear();
    },
  };
  return {
    storage: storage as unknown as Storage,
    rawStorage: storage,
    kvStore,
    tx,
    get,
    transaction,
    workspaceGets: () => get.mock.calls.filter(([key]) => key === WORKSPACE_KEY).length,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AWS EC2 workspace egress reads', () => {
  it('serves repeat reads from the parsed cache without repeating storage gets', async () => {
    const f = createStorage(workspace());
    const first = await readAwsEc2EgressWorkspace(f.storage, REF);
    const second = await readAwsEc2EgressWorkspace(f.storage, REF);

    expect(first).toEqual(workspace());
    expect(second).toEqual(workspace());
    expect(f.workspaceGets()).toBe(1);
  });

  it('shares cache entries across storage wrappers over the same kv', async () => {
    const f = createStorage(workspace());
    const otherGet = vi.fn(async (key: string) => f.kvStore.get(key));
    const other = { ...f.rawStorage, get: otherGet };

    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(await readAwsEc2EgressWorkspace(other as unknown as Storage, REF)).toEqual(workspace());
    expect(f.workspaceGets()).toBe(1);
    expect(otherGet).not.toHaveBeenCalled();
  });

  it('returns null for non-aws refs without reading storage or touching the cache', async () => {
    const f = createStorage(workspace());

    expect(await readAwsEc2EgressWorkspace(f.storage, null)).toBeNull();
    expect(await readAwsEc2EgressWorkspace(f.storage, 'cloudflare/other')).toBeNull();
    expect(f.get).not.toHaveBeenCalled();
  });

  it('returns null for a mismatched ref and still reuses the parsed record', async () => {
    const f = createStorage(workspace());
    const otherRef =
      'aws-ec2/sbx_test/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000099';

    expect(await readAwsEc2EgressWorkspace(f.storage, otherRef)).toBeNull();
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(await readAwsEc2EgressWorkspace(f.storage, otherRef)).toBeNull();
    expect(f.workspaceGets()).toBe(1);
  });

  it('caches missing and invalid records as null', async () => {
    const missing = createStorage();
    expect(await readAwsEc2EgressWorkspace(missing.storage, REF)).toBeNull();
    expect(await readAwsEc2EgressWorkspace(missing.storage, REF)).toBeNull();
    expect(missing.workspaceGets()).toBe(1);

    const invalid = createStorage({ not: 'a workspace' });
    expect(await readAwsEc2EgressWorkspace(invalid.storage, REF)).toBeNull();
    expect(await readAwsEc2EgressWorkspace(invalid.storage, REF)).toBeNull();
    expect(invalid.workspaceGets()).toBe(1);

    const invalidMatchingRef = createStorage({ ...workspace(), phase: 'not-a-phase' });
    expect(await readAwsEc2EgressWorkspace(invalidMatchingRef.storage, REF)).toBeNull();
    expect(await readAwsEc2EgressWorkspace(invalidMatchingRef.storage, REF)).toBeNull();
    expect(invalidMatchingRef.workspaceGets()).toBe(1);
  });

  it('falls back to the storage object as the cache key without a kv view', async () => {
    const f = createStorage(workspace(), { kv: false });

    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(f.workspaceGets()).toBe(1);
  });

  it('expires cached entries after the TTL', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const f = createStorage(workspace());

    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    now.mockReturnValue(1000 + AWS_EC2_WORKSPACE_CACHE_TTL_MS - 1);
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(f.workspaceGets()).toBe(1);

    now.mockReturnValue(1000 + AWS_EC2_WORKSPACE_CACHE_TTL_MS);
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(f.workspaceGets()).toBe(2);
  });

  it('evicts entries beyond the max cache size', async () => {
    const first = createStorage(workspace());
    expect(await readAwsEc2EgressWorkspace(first.storage, REF)).toEqual(workspace());
    for (let index = 0; index < AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES; index += 1) {
      const other = createStorage(workspace());
      expect(await readAwsEc2EgressWorkspace(other.storage, REF)).toEqual(workspace());
    }

    expect(await readAwsEc2EgressWorkspace(first.storage, REF)).toEqual(workspace());
    expect(first.workspaceGets()).toBe(2);
  });

  it('evicts the least recently used entry rather than the oldest inserted', async () => {
    const storages = Array.from({ length: AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES }, () =>
      createStorage(workspace())
    );
    for (const entry of storages) {
      expect(await readAwsEc2EgressWorkspace(entry.storage, REF)).toEqual(workspace());
    }
    // Refresh the first entry so the second becomes the least recently used.
    expect(await readAwsEc2EgressWorkspace(storages[0].storage, REF)).toEqual(workspace());
    const added = createStorage(workspace());
    expect(await readAwsEc2EgressWorkspace(added.storage, REF)).toEqual(workspace());

    expect(await readAwsEc2EgressWorkspace(storages[0].storage, REF)).toEqual(workspace());
    expect(storages[0].workspaceGets()).toBe(1);
    expect(await readAwsEc2EgressWorkspace(storages[1].storage, REF)).toEqual(workspace());
    expect(storages[1].workspaceGets()).toBe(2);
  });

  it('frees cache capacity on invalidation without evicting another entry', async () => {
    const storages = Array.from({ length: AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES }, () =>
      createStorage(workspace())
    );
    for (const entry of storages) {
      expect(await readAwsEc2EgressWorkspace(entry.storage, REF)).toEqual(workspace());
    }
    // Invalidation removes the newest entry, leaving the cache one slot below capacity.
    invalidateAwsEc2WorkspaceCache(storages[storages.length - 1].storage);
    const added = createStorage(workspace());
    expect(await readAwsEc2EgressWorkspace(added.storage, REF)).toEqual(workspace());

    // The oldest active entry must stay cached because the invalidation freed a slot.
    expect(await readAwsEc2EgressWorkspace(storages[0].storage, REF)).toEqual(workspace());
    expect(storages[0].workspaceGets()).toBe(1);
  });

  it('keeps raw reads uncached for lifecycle storage callers', async () => {
    const f = createStorage(workspace());
    const storage = awsEc2WorkspaceStorage(f.storage);

    expect(await storage.get()).toEqual(workspace());
    expect(await storage.get()).toEqual(workspace());
    expect(f.workspaceGets()).toBe(2);
  });
});

describe('AWS EC2 workspace cache invalidation', () => {
  it('invalidates on put before the transaction and again after it', async () => {
    const f = createStorage(workspace({ phase: 'starting' }));
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(
      workspace({ phase: 'starting' })
    );

    const gate = deferred();
    f.transaction.mockImplementationOnce(async run => {
      await gate.promise;
      return run(f.tx);
    });
    const putPromise = awsEc2WorkspaceStorage(f.storage).put(workspace({ phase: 'active' }));
    // While the transaction is in flight, a read misses the pre-invalidated cache.
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(
      workspace({ phase: 'starting' })
    );
    expect(f.workspaceGets()).toBe(2);
    // A concurrent read populated the old value; the post-transaction invalidation clears it.
    gate.resolve();
    await putPromise;
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace({ phase: 'active' }));
    expect(f.workspaceGets()).toBe(3);
  });

  it('clears a cached entry when a put transaction fails', async () => {
    const f = createStorage(workspace());
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    f.transaction.mockRejectedValueOnce(new Error('transaction failed'));

    await expect(awsEc2WorkspaceStorage(f.storage).put(workspace())).rejects.toThrow(
      'transaction failed'
    );
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(f.workspaceGets()).toBe(2);
  });

  it('invalidates when delete removes the matching record', async () => {
    const f = createStorage(workspace());
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());

    await awsEc2WorkspaceStorage(f.storage).delete(REF);
    expect(f.kvStore.has(WORKSPACE_KEY)).toBe(false);
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toBeNull();
    expect(f.workspaceGets()).toBe(2);
  });

  it('does not invalidate or delete when delete ref does not match', async () => {
    const f = createStorage(workspace());
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());

    await awsEc2WorkspaceStorage(f.storage).delete('aws-ec2/other');
    expect(f.kvStore.get(WORKSPACE_KEY)).toEqual(workspace());
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    expect(f.workspaceGets()).toBe(1);
  });

  it('does not cache an in-flight read that finishes after invalidation', async () => {
    const f = createStorage(workspace({ phase: 'starting' }));
    const gate = deferred<unknown>();
    f.get.mockImplementationOnce(async () => gate.promise);

    const readPromise = readAwsEc2EgressWorkspace(f.storage, REF);
    await vi.waitFor(() => expect(f.get).toHaveBeenCalledTimes(1));
    f.kvStore.set(WORKSPACE_KEY, workspace({ phase: 'active' }));
    invalidateAwsEc2WorkspaceCache(f.storage);
    gate.resolve(workspace({ phase: 'starting' }));

    expect(await readPromise).toEqual(workspace({ phase: 'starting' }));
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace({ phase: 'active' }));
    expect(f.workspaceGets()).toBe(2);
  });

  it('invalidates on storage generation wipe during initializeStorage', async () => {
    const f = createStorage(workspace());
    f.kvStore.set(CONTROL_PLANE_STORAGE_GENERATION_KEY, 1);
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toEqual(workspace());
    const getsBeforeWipe = f.workspaceGets();

    const owners = {
      allocation: { adopt: async () => {} },
      provider: {
        build: () => ({}) as never,
        bind: async () => {},
        restore: async () => {
          throw new Error('not used on a generation wipe');
        },
      },
      sessions: { notify: async () => {} },
    } as unknown as StorageInitOwners;
    const platform = {
      sandboxId: 'sbx_test',
      timers: () => ({ providerStopAttemptMs: 1000 }),
    } as never;

    await initializeStorage(platform, f.storage as never, {} as never, owners);

    expect(f.kvStore.has(WORKSPACE_KEY)).toBe(false);
    expect(await readAwsEc2EgressWorkspace(f.storage, REF)).toBeNull();
    expect(f.workspaceGets()).toBe(getsBeforeWipe + 1);
  });
});
