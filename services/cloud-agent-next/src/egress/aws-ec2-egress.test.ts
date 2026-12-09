import { describe, expect, it, vi } from 'vitest';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import { awsEc2Ref, type AwsEc2Workspace } from '../sandbox-control/aws-ec2-lifecycle.js';
import type { ScopedScmGrant } from '../scm-broker/scoped-admission.js';
import type { Env } from '../types.js';
import { createAwsEgressIdentity, type AwsScopedEgressContext } from './aws-egress-identity.js';

async function fixture() {
  const now = 1_000_000;
  let clock = now;
  const config: AwsEc2ByocConfiguration = {
    region: 'us-east-1',
    roleArn: 'arn:aws:iam::123456789012:role/controller',
    externalId: crypto.randomUUID(),
    stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/test/12345678-abcd',
    bucket: 'sandbox-bucket',
    templateVersion: 1,
    subnetId: 'subnet-0123456789abcdef0',
    securityGroupId: 'sg-0123456789abcdef0',
    imageId: 'ami-0123456789abcdef0',
    launchTemplateId: 'lt-0123456789abcdef0',
    launchTemplateVersion: 1,
    installation: crypto.randomUUID(),
  };
  const sandboxId = 'sbx-test';
  const allocationId = crypto.randomUUID();
  const instanceId = 'i-0123456789abcdef0';
  const generation = crypto.randomUUID();
  const workspace: AwsEc2Workspace = {
    sandboxId,
    config,
    generation,
    phase: 'starting',
    instanceId,
    createdForAllocation: allocationId,
    allocation: { id: allocationId, startedAt: now, granted: true },
  };
  const context: AwsScopedEgressContext<ScopedScmGrant> = {
    sandboxId,
    ownerId: 'user-1',
    provider: 'aws-ec2',
    byoc: { userId: 'user-1', credentialId: crypto.randomUUID() },
    available: true,
    containmentEnabled: true,
    allocation: { active: true, allocationId, providerRef: awsEc2Ref(workspace) },
    outboundContainerId: null,
    grants: [],
    liveMemberIds: [],
    identityBinding: 'session',
    audit: true,
    allowlist: ['example.com'],
    ec2: workspace,
  };
  const resolveEc2Configuration = vi.fn(async () => config);
  const identity = createAwsEgressIdentity<ScopedScmGrant, typeof context>({
    env: {} as Env,
    readContext: async () => context,
    serial: run => run(),
    resolveEc2Configuration,
    now: () => clock,
  });
  const proof = { instanceId, allocationId };
  const advance = (ms: number) => {
    clock += ms;
  };
  return { identity, proof, advance, resolveEc2Configuration, config, context, workspace };
}

describe('EC2 host egress admission', () => {
  it('admits the granted allocation and fences it after stop', async () => {
    const f = await fixture();
    const verified = await f.identity.authenticate(await f.identity.readContext(), f.proof);
    await expect(f.identity.withCurrent(verified, () => true)).resolves.toBe(true);
    f.workspace.phase = 'stopping';
    await expect(f.identity.withCurrent(verified, () => true)).rejects.toMatchObject({
      code: 'allocation_unavailable',
    });
  });

  it('refuses an allocation whose stack proxy grant is not recorded', async () => {
    const f = await fixture();
    delete f.workspace.allocation.granted;
    await expect(f.identity.authenticate(f.context, f.proof)).rejects.toMatchObject({
      status: 403,
      code: 'allocation_unavailable',
    });
  });

  it('rejects a grant for another instance or allocation before reading the owner configuration', async () => {
    const f = await fixture();
    for (const proof of [
      { ...f.proof, instanceId: 'i-0123456789abcdef1' },
      { ...f.proof, allocationId: crypto.randomUUID() },
    ])
      await expect(f.identity.authenticate(f.context, proof)).rejects.toMatchObject({
        status: 401,
        code: 'invalid_identity',
      });
    expect(f.resolveEc2Configuration).not.toHaveBeenCalled();
  });

  it('rejects a host if it uses an earlier enrollment configuration', async () => {
    const f = await fixture();
    f.resolveEc2Configuration.mockResolvedValue({ ...f.config, installation: crypto.randomUUID() });
    await expect(f.identity.authenticate(f.context, f.proof)).rejects.toMatchObject({
      status: 403,
      code: 'connection_changed',
    });
  });

  it('admits a workspace across an in-place stack update of the mutable image fields', async () => {
    const f = await fixture();
    f.workspace.config = { ...f.config, imageId: 'ami-0aaaaaaaaaaaaaaaa' };
    f.resolveEc2Configuration.mockResolvedValue({
      ...f.config,
      templateVersion: 2,
      imageId: 'ami-0bbbbbbbbbbbbbbbb',
      launchTemplateVersion: 2,
    });
    await expect(f.identity.authenticate(f.context, f.proof)).resolves.toMatchObject({
      initialBinding: expect.any(String),
    });
  });

  it.each([
    [
      'stackId',
      { stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/other/12345678-abcd' },
    ],
    ['installation', { installation: crypto.randomUUID() }],
  ])('rejects a workspace whose immutable %s changed', async (_field, change) => {
    const f = await fixture();
    f.resolveEc2Configuration.mockResolvedValue({ ...f.config, ...change });
    await expect(f.identity.authenticate(f.context, f.proof)).rejects.toMatchObject({
      status: 403,
      code: 'connection_changed',
    });
  });

  it('rejects a workspace whose pinned egress allocation changed', async () => {
    const f = await fixture();
    f.workspace.config = { ...f.config, egressAllocationId: 'eipalloc-0123456789abcdef0' };
    f.resolveEc2Configuration.mockResolvedValue({
      ...f.config,
      egressAllocationId: 'eipalloc-0aaaaaaaaaaaaaaaa',
    });
    await expect(f.identity.authenticate(f.context, f.proof)).rejects.toMatchObject({
      status: 403,
      code: 'connection_changed',
    });
  });

  it('bounds one admission to its window', async () => {
    const f = await fixture();
    const verified = await f.identity.authenticate(await f.identity.readContext(), f.proof);
    f.advance(60_000);
    await expect(f.identity.withCurrent(verified, () => true)).rejects.toMatchObject({
      code: 'allocation_unavailable',
    });
  });
});
