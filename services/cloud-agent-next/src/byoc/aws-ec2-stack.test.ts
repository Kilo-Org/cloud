import { describe, expect, it } from 'vitest';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import { AWS_EC2_TIER_SUPPORT_OUTPUT } from '@kilocode/worker-utils/aws-ec2';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_STACK_PARAMETER_METADATA,
  AWS_EC2_STACK_PARAMETERS,
  assertAwsEc2Stack,
  awsEc2StackSupportsTiers,
  awsEc2TierSupport,
  parseAwsEc2StackConfiguration,
  readAwsEc2StackForTiers,
  resolveAwsEc2Stack,
  validateAwsEc2Stack,
} from './aws-ec2-stack.js';
const config = {
  region: 'us-east-1' as const,
  roleArn: 'arn:aws:iam::123456789012:role/customer',
  externalId: '00000000000000000000000000000001',
  stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/customer/12345678-abcd',
  bucket: 'sandbox-bucket',
  templateVersion: 1 as const,
  subnetId: 'subnet-0123456789abcdef0',
  securityGroupId: 'sg-0123456789abcdef0',
  imageId: 'ami-0123456789abcdef0',
  launchTemplateId: 'lt-0123456789abcdef0',
  launchTemplateVersion: 4,
  installation: '00000000-0000-4000-8000-000000000001',
};

function stack(outputs: Record<string, string>): AwsStack {
  return {
    stackId: config.stackId,
    stackName: 'customer',
    status: 'CREATE_COMPLETE',
    parameters: {},
    outputs: {
      Provider: 'aws-ec2',
      TemplateVersion: String(config.templateVersion),
      InstallationId: config.installation,
      ControllerRoleArn: config.roleArn,
      ArtifactBucket: config.bucket,
      PrivateSubnetId: config.subnetId,
      HostSecurityGroupId: config.securityGroupId,
      HostAmiId: config.imageId,
      LaunchTemplateId: config.launchTemplateId,
      LaunchTemplateVersion: String(config.launchTemplateVersion),
      ...outputs,
    },
  };
}

describe('AWS EC2 stack contract catalogs', () => {
  it('defines one metadata entry per CloudFormation parameter', () => {
    expect(Object.keys(AWS_EC2_STACK_PARAMETER_METADATA).sort()).toEqual(
      Object.values(AWS_EC2_STACK_PARAMETERS).sort()
    );
  });

  it('preserves every Quick-Create parameter during Change Set updates', () => {
    for (const [name, metadata] of Object.entries(AWS_EC2_STACK_PARAMETER_METADATA)) {
      if (metadata.quickCreate !== 'never')
        expect(metadata.preserveOnUpdate, name).not.toBe('never');
    }
  });

  it('maps canonical stack outputs and pinned output drift', () => {
    const base = {
      region: config.region,
      roleArn: config.roleArn,
      externalId: config.externalId,
      stackId: config.stackId,
      installation: config.installation,
    };
    const pins = {
      artifactBucket: config.bucket,
      privateSubnetId: config.subnetId,
      hostSecurityGroupId: config.securityGroupId,
      launchTemplateId: config.launchTemplateId,
    };
    const resolved = parseAwsEc2StackConfiguration({ stack: stack({}), base, pins });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.configuration.bucket).toBe(config.bucket);
    expect(resolved.configuration.launchTemplateId).toBe(config.launchTemplateId);
    expect(resolved.configuration.launchTemplateVersion).toBe(config.launchTemplateVersion);

    const drifted = parseAwsEc2StackConfiguration({
      stack: stack({ ArtifactBucket: 'other-bucket' }),
      base,
      pins,
    });
    expect(drifted.ok).toBe(false);
    if (drifted.ok) return;
    expect(drifted.failures).toContain('pinned_output_mismatch');
  });
});

describe('AWS EC2 sandbox stack contract', () => {
  it('accepts a stack created before sandbox size tiers and reports one size', () => {
    expect(() => assertAwsEc2Stack(stack({}), config)).not.toThrow();
    expect(awsEc2StackSupportsTiers(stack({}))).toBe(false);
  });

  it('reports size tier support only for the current marker', () => {
    expect(awsEc2StackSupportsTiers(stack({ [AWS_EC2_TIER_SUPPORT_OUTPUT]: '1' }))).toBe(true);
    expect(awsEc2StackSupportsTiers(stack({ [AWS_EC2_TIER_SUPPORT_OUTPUT]: '2' }))).toBe(false);
  });

  it('reports an updating stack as unavailable instead of outdated', () => {
    expect(awsEc2TierSupport({ ...stack({}), status: 'UPDATE_IN_PROGRESS' })).toBe('unavailable');
    expect(awsEc2TierSupport({ ...stack({}), status: 'ROLLBACK_IN_PROGRESS' })).toBe('unavailable');
    expect(awsEc2TierSupport({ ...stack({}), status: 'ROLLBACK_COMPLETE' })).toBe('unavailable');
  });

  it('reports an old settled stack as needing the update', () => {
    expect(awsEc2TierSupport(stack({}))).toBe('update_required');
    expect(awsEc2TierSupport(stack({ [AWS_EC2_TIER_SUPPORT_OUTPUT]: '2' }))).toBe(
      'update_required'
    );
  });

  it('reports a supported settled stack', () => {
    expect(awsEc2TierSupport(stack({ [AWS_EC2_TIER_SUPPORT_OUTPUT]: '1' }))).toBe('supported');
  });

  it('resolves live mutable TemplateVersion, HostAmiId, and numbered LaunchTemplateVersion across in-place stack updates', () => {
    const updated = assertAwsEc2Stack(
      stack({
        TemplateVersion: '2',
        HostAmiId: 'ami-fedcba98765432100',
        LaunchTemplateVersion: '5',
        EgressAllocationId: 'eipalloc-0123456789abcdef0',
        KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-4333-8444-555555555555',
      }),
      config
    );
    expect(updated.templateVersion).toBe(2);
    expect(updated.imageId).toBe('ami-fedcba98765432100');
    expect(updated.launchTemplateVersion).toBe(5);
    expect(updated.egressAllocationId).toBe('eipalloc-0123456789abcdef0');
  });

  it('preserves the stored egress IP when resolving live stack outputs', async () => {
    const pinned = { ...config, egressIp: '203.0.113.10' };
    const resolved = assertAwsEc2Stack(stack({}), pinned);
    expect(resolved.egressIp).toBe('203.0.113.10');
    expect(resolveAwsEc2Stack(stack({}), pinned, config.imageId).egressIp).toBe('203.0.113.10');
    const validated = await validateAwsEc2Stack({
      config: pinned,
      approvedImages: config.imageId,
      read: async () => stack({}),
      validateTemplate: async () => {},
    });
    expect(validated.config.egressIp).toBe('203.0.113.10');
  });

  it('rejects non-numeric launch template version, LaunchTemplateId drift, pinned EIP/KMS drift, and unsupported template versions', () => {
    expect(() => assertAwsEc2Stack(stack({ LaunchTemplateVersion: '$Latest' }), config)).toThrow(
      'byoc_aws_connection_changed'
    );
    expect(() =>
      assertAwsEc2Stack(stack({ LaunchTemplateId: 'lt-fedcba98765432100' }), config)
    ).toThrow('byoc_aws_connection_changed');
    expect(() => assertAwsEc2Stack(stack({ TemplateVersion: '3' }), config)).toThrow(
      'byoc_aws_stack_outdated'
    );
    const pinned = {
      ...config,
      egressAllocationId: 'eipalloc-0123456789abcdef0',
      kmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-4333-8444-555555555555',
    };
    expect(() =>
      assertAwsEc2Stack(stack({ EgressAllocationId: 'eipalloc-fedcba98765432100' }), pinned)
    ).toThrow('byoc_aws_connection_changed');
    expect(() =>
      assertAwsEc2Stack(
        stack({
          EgressAllocationId: pinned.egressAllocationId,
          KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/99999999-2222-4333-8444-555555555555',
        }),
        pinned
      )
    ).toThrow('byoc_aws_connection_changed');
  });

  it('validates approvedImages against the live HostAmiId so stacks can upgrade off a retired stored AMI', async () => {
    const newAmi = 'ami-fedcba98765432100';
    let validatedVersion: number | undefined;
    const { config: resolved } = await validateAwsEc2Stack({
      config, // stored imageId is ami-0123456789abcdef0 (retired)
      approvedImages: newAmi,
      read: async () => stack({ HostAmiId: newAmi, LaunchTemplateVersion: '6' }),
      validateTemplate: async live => {
        validatedVersion = live.launchTemplateVersion;
      },
    });
    expect(resolved.imageId).toBe(newAmi);
    expect(resolved.launchTemplateVersion).toBe(6);
    expect(validatedVersion).toBe(6);
    expect(() =>
      resolveAwsEc2Stack(stack({ HostAmiId: 'ami-00000000000000000' }), config, newAmi)
    ).toThrow('byoc_aws_not_ready');
  });
});

describe('AWS EC2 tier stack read', () => {
  const value = stack({ [AWS_EC2_TIER_SUPPORT_OUTPUT]: '1' });
  const noDelay = { sleep: async () => {}, now: () => 0 };

  it('retries a timed-out read and returns the stack', async () => {
    let reads = 0;
    const result = await readAwsEc2StackForTiers({
      deadlineAt: 60_000,
      ...noDelay,
      read: async () => {
        reads += 1;
        if (reads === 1) throw new DOMException('timed out', 'TimeoutError');
        return value;
      },
    });
    expect(result).toEqual({ kind: 'stack', stack: value });
    expect(reads).toBe(2);
  });

  it('retries a throttled response', async () => {
    let reads = 0;
    const result = await readAwsEc2StackForTiers({
      deadlineAt: 60_000,
      ...noDelay,
      read: async () => {
        reads += 1;
        if (reads === 1) throw new AwsRequestError(429, 'Throttling');
        return value;
      },
    });
    expect(result.kind).toBe('stack');
    expect(reads).toBe(2);
  });

  it('retries the transport error the AWS client emits on a timeout', async () => {
    let reads = 0;
    const result = await readAwsEc2StackForTiers({
      deadlineAt: 60_000,
      ...noDelay,
      read: async () => {
        reads += 1;
        if (reads === 1) throw new AwsRequestError(0, 'TransportError');
        return value;
      },
    });
    expect(result.kind).toBe('stack');
    expect(reads).toBe(2);
  });

  it('does not retry a forbidden read', async () => {
    let reads = 0;
    const result = await readAwsEc2StackForTiers({
      deadlineAt: 60_000,
      ...noDelay,
      read: async () => {
        reads += 1;
        throw new AwsRequestError(403, 'AccessDenied');
      },
    });
    expect(result).toEqual({ kind: 'forbidden' });
    expect(reads).toBe(1);
  });

  it('does not retry a missing stack', async () => {
    let reads = 0;
    const result = await readAwsEc2StackForTiers({
      deadlineAt: 60_000,
      ...noDelay,
      read: async () => {
        reads += 1;
        throw new AwsRequestError(404, 'NotFound');
      },
    });
    expect(result).toEqual({ kind: 'unavailable' });
    expect(reads).toBe(1);
  });

  it('stops when the launch deadline is spent', async () => {
    let reads = 0;
    const result = await readAwsEc2StackForTiers({
      deadlineAt: 10_000,
      sleep: async () => {},
      now: () => 20_000,
      read: async () => {
        reads += 1;
        return value;
      },
    });
    expect(result).toEqual({ kind: 'unavailable' });
    expect(reads).toBe(0);
  });
});
