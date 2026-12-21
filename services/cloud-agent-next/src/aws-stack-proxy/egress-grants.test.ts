import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STANDARD_SCM_HOSTS } from '@kilocode/worker-utils/scm-capability-contract';
import { awsStackProxyEgress, awsStackProxyRoleAccountId } from './egress-grants.js';
import type { AwsEc2Egress } from '../sandbox-control/aws-ec2-lifecycle.js';
import type { Env } from '../types.js';

const buildNativeEgressAllowlistMock = vi.hoisted(() =>
  vi.fn(() => ['compiled.example.com', 'github.com'])
);

vi.mock('../sandbox-control/egress-policy.js', () => ({
  buildNativeEgressAllowlist: buildNativeEgressAllowlistMock,
}));

const installation = '11111111-1111-4111-8111-111111111111';
const allocationId = '22222222-2222-4222-8222-222222222222';
const generation = '33333333-3333-4333-8333-333333333333';
const validRoleArn = 'arn:aws:iam::123456789012:role/kilocode-egress';

type GrantWorkspace = Parameters<AwsEc2Egress['grant']>[0];

function workspace(
  options: { roleArn?: string; installation?: string; region?: string } = {}
): GrantWorkspace {
  return {
    sandboxId: 'sbx_test',
    generation,
    config: {
      roleArn: options.roleArn ?? validRoleArn,
      installation: options.installation ?? installation,
      region: options.region ?? 'us-east-1',
    },
    privateIp: '10.84.1.20',
    instanceId: 'i-0123456789abcdef0',
    allocation: { id: allocationId },
  } as unknown as GrantWorkspace;
}

function makeEnv() {
  const grant = vi.fn(async () => undefined);
  const revoke = vi.fn(async (): Promise<'revoked' | 'pending'> => 'revoked');
  const getByName = vi.fn(() => ({ grant, revoke }));
  const env = { AWS_STACK_PROXY: { getByName } } as unknown as Env;
  return { env, getByName, grant, revoke };
}

describe('awsStackProxyRoleAccountId', () => {
  it('returns the 12-digit account ID for valid AWS IAM role ARNs', () => {
    expect(awsStackProxyRoleAccountId(validRoleArn)).toBe('123456789012');
    expect(awsStackProxyRoleAccountId('arn:aws:iam::123456789012:role/path/to/role')).toBe(
      '123456789012'
    );
  });

  it('throws for malformed and non-role ARNs', () => {
    for (const roleArn of [
      '',
      'not-an-arn',
      'arn:aws:iam::12345678901:role/test',
      'arn:aws:iam::123456789012:user/test',
      'arn:aws:sts::123456789012:assumed-role/test/session',
      'arn:aws-cn:iam::123456789012:role/test',
      'arn:aws:iam::123456789012:role/',
      'arn:aws:iam::123456789012:role/test ',
      'not:an:aws:role:123456789012:test',
    ]) {
      expect(() => awsStackProxyRoleAccountId(roleArn)).toThrow('Invalid AWS role ARN');
    }
  });
});

describe('awsStackProxyEgress', () => {
  beforeEach(() => {
    buildNativeEgressAllowlistMock.mockClear();
  });

  it('fails closed without allowlist building or stack proxy calls for invalid ARNs', async () => {
    const invalidRoleArns = [
      '',
      'not-an-arn',
      'arn:aws:iam::12345678901:role/test',
      'arn:aws:iam::1234567890123:role/test',
      'arn:aws:iam::123456789012:user/test',
      'arn:aws:iam::123456789012:instance-profile/test',
      'arn:aws:iam::123456789012:root',
      'arn:aws:sts::123456789012:assumed-role/test/session',
      'arn:aws:iam:us-east-1:123456789012:role/test',
      'arn:aws-cn:iam::123456789012:role/test',
      'arn:aws:iam::123456789012:role/',
      'arn:aws:iam::123456789012:role/test ',
      'arn:aws:iam::123456789012:role/test\n',
      'not:an:aws:role:123456789012:test',
    ];

    for (const roleArn of invalidRoleArns) {
      const { env, getByName, grant } = makeEnv();
      const egress = awsStackProxyEgress(env, {
        allowlist: ['api.example.com'],
        audit: false,
      });

      await expect(egress.grant(workspace({ roleArn }))).rejects.toThrow('Invalid AWS role ARN');
      expect(buildNativeEgressAllowlistMock).not.toHaveBeenCalled();
      expect(getByName).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
    }
  });

  it('forwards valid role grants with the extracted account ID and full policy', async () => {
    const { env, getByName, grant } = makeEnv();
    const policy = {
      allowlist: ['api.example.com'],
      audit: true,
      networkSecretHosts: ['secret.example.com'],
      build: { environmentId: 'env_123', buildId: 'build_456' },
    };
    const egress = awsStackProxyEgress(env, policy);

    await egress.grant(workspace({ roleArn: 'arn:aws:iam::123456789012:role/path/to/role' }));

    expect(buildNativeEgressAllowlistMock).toHaveBeenCalledWith({
      env,
      allowlist: policy.allowlist,
      networkSecretHosts: policy.networkSecretHosts,
      providerRoutingTargets: [],
    });
    expect(getByName).toHaveBeenCalledWith(installation);
    expect(grant).toHaveBeenCalledWith(
      { region: 'us-east-1', accountId: '123456789012' },
      {
        address: '10.84.1.20',
        instanceId: 'i-0123456789abcdef0',
        sandboxId: 'sbx_test',
        allocationId,
        allocationRef: `aws-ec2/sbx_test/${generation}/${allocationId}`,
        allowlist: ['compiled.example.com', 'github.com'],
        audit: true,
        interceptedHosts: [...STANDARD_SCM_HOSTS],
        networkSecretHosts: ['secret.example.com'],
        build: policy.build,
      }
    );
  });

  it('omits optional grant fields when the policy does not set them', async () => {
    const { env, getByName, grant } = makeEnv();
    const egress = awsStackProxyEgress(env, { audit: false });

    await egress.grant(workspace());

    expect(buildNativeEgressAllowlistMock).not.toHaveBeenCalled();
    expect(getByName).toHaveBeenCalledWith(installation);
    expect(grant).toHaveBeenCalledWith(
      { region: 'us-east-1', accountId: '123456789012' },
      {
        address: '10.84.1.20',
        instanceId: 'i-0123456789abcdef0',
        sandboxId: 'sbx_test',
        allocationId,
        allocationRef: `aws-ec2/sbx_test/${generation}/${allocationId}`,
        audit: false,
        interceptedHosts: [...STANDARD_SCM_HOSTS],
      }
    );
  });

  it('revokes through the installation stack proxy and returns its status', async () => {
    const { env, getByName, revoke } = makeEnv();
    revoke.mockResolvedValueOnce('pending');
    const egress = awsStackProxyEgress(env, { audit: false });

    await expect(egress.revoke(workspace())).resolves.toBe('pending');
    expect(getByName).toHaveBeenCalledWith(installation);
    expect(revoke).toHaveBeenCalledWith('10.84.1.20', allocationId);
  });
});
