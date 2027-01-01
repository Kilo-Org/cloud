import {
  awsEc2Ref,
  awsEc2WorkspaceSchema,
  type AwsEc2Workspace,
  type AwsEc2WorkspaceStorage,
} from '../../sandbox-control/aws-ec2-lifecycle.js';
import { StorageValueCache } from './storage-cache.js';

const WORKSPACE_KEY = 'aws-ec2-workspace';
type Storage = Pick<DurableObjectStorage, 'get' | 'transaction' | 'delete'>;

export const AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES = 64;
export const AWS_EC2_WORKSPACE_CACHE_TTL_MS = 60_000;

const workspaceCache = new StorageValueCache<AwsEc2Workspace | null>(
  AWS_EC2_WORKSPACE_CACHE_MAX_ENTRIES,
  AWS_EC2_WORKSPACE_CACHE_TTL_MS
);

/** Drops the cached parsed workspace for a DO storage and defends against stale in-flight reads. */
export function invalidateAwsEc2WorkspaceCache(storage: object): void {
  workspaceCache.invalidate(storage);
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
  const key = workspaceCache.keyFor(storage);
  const cached = workspaceCache.read(key);
  if (cached !== undefined) {
    return cached.data && awsEc2Ref(cached.data) === ref ? cached.data : null;
  }
  const version = workspaceCache.version(key);
  const workspace = awsEc2WorkspaceSchema.safeParse(await storage.get(WORKSPACE_KEY)).data ?? null;
  if (workspaceCache.version(key) === version) workspaceCache.write(key, workspace);
  return workspace && awsEc2Ref(workspace) === ref ? workspace : null;
}
