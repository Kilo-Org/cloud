import {
  awsEc2Ref,
  awsEc2WorkspaceSchema,
  type AwsEc2WorkspaceStorage,
} from '../../sandbox-control/aws-ec2-lifecycle.js';

const WORKSPACE_KEY = 'aws-ec2-workspace';
type Storage = Pick<DurableObjectStorage, 'get' | 'transaction' | 'delete'>;

export function awsEc2WorkspaceStorage(storage: Storage): AwsEc2WorkspaceStorage {
  return {
    get: () => storage.get(WORKSPACE_KEY),
    put: workspace => storage.transaction(transaction => transaction.put(WORKSPACE_KEY, workspace)),
    delete: ref =>
      storage.transaction(async transaction => {
        const workspace = awsEc2WorkspaceSchema
          .optional()
          .parse(await transaction.get(WORKSPACE_KEY));
        if (workspace && awsEc2Ref(workspace) === ref) await transaction.delete(WORKSPACE_KEY);
      }),
  };
}

export async function readAwsEc2EgressWorkspace(storage: Storage, ref: string | null) {
  if (!ref?.startsWith('aws-ec2/')) return null;
  const workspace = awsEc2WorkspaceSchema.safeParse(await storage.get(WORKSPACE_KEY)).data;
  return workspace && awsEc2Ref(workspace) === ref ? workspace : null;
}
