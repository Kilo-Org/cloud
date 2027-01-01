import {
  awsEc2Ref,
  awsEc2WorkspaceSchema,
  type AwsEc2Workspace,
  type AwsEc2WorkspaceStorage,
} from '../../sandbox-control/aws-ec2-lifecycle.js';

const WORKSPACE_KEY = 'aws-ec2-workspace';
type Storage = Pick<DurableObjectStorage, 'get' | 'transaction' | 'delete'>;
type WorkspaceCacheEntry = { data: AwsEc2Workspace | null; expiresAt: number };

export const AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES = 64;
export const AWS_EC2_WORKSPACE_CACHE_TTL_MS = 60_000;

const workspaceCache = new WeakMap<object, WorkspaceCacheEntry>();
const workspaceVersions = new WeakMap<object, number>();
const workspaceCacheOrder: WeakRef<object>[] = [];

function workspaceCacheKey(storage: object): object {
  return (storage as { kv?: object }).kv ?? storage;
}

function workspaceCacheVersion(key: object): number {
  return workspaceVersions.get(key) ?? 0;
}

function touchWorkspaceCacheOrder(key: object): void {
  for (let index = workspaceCacheOrder.length - 1; index >= 0; index -= 1) {
    const target = workspaceCacheOrder[index].deref();
    if (target === undefined || target === key) workspaceCacheOrder.splice(index, 1);
  }
  workspaceCacheOrder.push(new WeakRef(key));
  while (workspaceCacheOrder.length > AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES) {
    const evicted = workspaceCacheOrder.shift()?.deref();
    if (evicted !== undefined) workspaceCache.delete(evicted);
  }
}

function readCachedWorkspace(key: object): WorkspaceCacheEntry | undefined {
  const entry = workspaceCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= Date.now()) {
    workspaceCache.delete(key);
    return undefined;
  }
  touchWorkspaceCacheOrder(key);
  return entry;
}

function writeCachedWorkspace(key: object, data: AwsEc2Workspace | null): void {
  workspaceCache.set(key, {
    data,
    expiresAt: Date.now() + AWS_EC2_WORKSPACE_CACHE_TTL_MS,
  });
  touchWorkspaceCacheOrder(key);
}

/** Drops the cached parsed workspace for a DO storage and defends against stale in-flight reads. */
export function invalidateAwsEc2WorkspaceCache(storage: object): void {
  const key = workspaceCacheKey(storage);
  workspaceCache.delete(key);
  workspaceVersions.set(key, workspaceCacheVersion(key) + 1);
}

export function awsEc2WorkspaceStorage(storage: Storage): AwsEc2WorkspaceStorage {
  return {
    get: () => storage.get(WORKSPACE_KEY),
    put: async workspace => {
      invalidateAwsEc2WorkspaceCache(storage);
      await storage.transaction(transaction => transaction.put(WORKSPACE_KEY, workspace));
      invalidateAwsEc2WorkspaceCache(storage);
    },
    delete: async ref => {
      const deleted = await storage.transaction(async transaction => {
        const workspace = awsEc2WorkspaceSchema
          .optional()
          .parse(await transaction.get(WORKSPACE_KEY));
        if (workspace && awsEc2Ref(workspace) === ref) {
          await transaction.delete(WORKSPACE_KEY);
          return true;
        }
        return false;
      });
      if (deleted) invalidateAwsEc2WorkspaceCache(storage);
    },
  };
}

export async function readAwsEc2EgressWorkspace(storage: Storage, ref: string | null) {
  if (!ref?.startsWith('aws-ec2/')) return null;
  const key = workspaceCacheKey(storage);
  const cached = readCachedWorkspace(key);
  if (cached !== undefined) {
    return cached.data && awsEc2Ref(cached.data) === ref ? cached.data : null;
  }
  const version = workspaceCacheVersion(key);
  const workspace = awsEc2WorkspaceSchema.safeParse(await storage.get(WORKSPACE_KEY)).data ?? null;
  if (workspaceCacheVersion(key) === version) writeCachedWorkspace(key, workspace);
  return workspace && awsEc2Ref(workspace) === ref ? workspace : null;
}
