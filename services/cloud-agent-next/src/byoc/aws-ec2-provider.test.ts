import { describe, expect, it } from 'vitest';
import type { AwsEc2InstanceType } from '@kilocode/worker-utils/aws-ec2';
import { createByocAwsEc2ProviderAdapter } from './aws-ec2-provider.js';
import type { Env } from '../types.js';

const SANDBOX_ID = 'sbx-test';

function adapter(instanceType?: AwsEc2InstanceType) {
  return createByocAwsEc2ProviderAdapter({
    env: {} as Env,
    source: { userId: 'user-1', credentialId: crypto.randomUUID() },
    sandboxId: SANDBOX_ID,
    ...(instanceType === undefined ? {} : { instanceType }),
    storage: { get: async () => undefined, put: async () => {}, delete: async () => {} },
    egress: { audit: false },
  });
}

function ref(allocationId: string, sandboxId = SANDBOX_ID) {
  return `aws-ec2/${sandboxId}/${crypto.randomUUID()}/${allocationId}`;
}

describe('AWS EC2 runtime description', () => {
  it('describes the pinned instance type and its size', () => {
    const allocationId = crypto.randomUUID();
    expect(adapter('c7i.xlarge').describeRuntime?.(ref(allocationId))).toEqual({
      provider: 'aws',
      sandboxId: SANDBOX_ID,
      allocationId,
      instanceType: 'c7i.xlarge',
      vcpus: 4,
      memoryGib: 8,
      region: 'us-east-1',
    });
  });

  it('describes a legacy configuration at the launch template size', () => {
    expect(adapter().describeRuntime?.(ref(crypto.randomUUID()))).toMatchObject({
      instanceType: 'm7i.large',
      vcpus: 2,
      memoryGib: 8,
    });
  });

  it('refuses a ref owned by another sandbox', () => {
    expect(
      adapter('c7i.large').describeRuntime?.(ref(crypto.randomUUID(), 'sbx-other'))
    ).toBeUndefined();
  });
});
