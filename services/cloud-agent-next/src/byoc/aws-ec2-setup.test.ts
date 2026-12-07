import { describe, expect, it } from 'vitest';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import type { Env } from '../types.js';
import {
  assertAwsEc2ApprovedImage,
  awsEc2ApprovedImages,
  awsEc2ControllerRoleArn,
  awsEc2SetupEnrollment,
  awsEc2SetupValidation,
  awsEc2StackVerificationFailure,
} from './aws-ec2-setup.js';
import { assertAwsEc2Stack } from './aws-ec2-stack.js';
import { AwsSetupError, ByocAwsProviderError } from './aws-errors.js';

const configuration = { roleArn: 'arn:aws:iam::123456789012:role/kilo-controller-x' };
const byocConfiguration = {
  imageId: 'ami-0123456789abcdef0',
} as unknown as AwsEc2ByocConfiguration;
function thrown(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a thrown error');
}
function poll(input: { assume?: () => Promise<string>; status?: string; read?: () => never }) {
  return awsEc2SetupValidation({
    assume: input.assume ?? (async () => 'credentials'),
    read:
      input.read ??
      (async () => ({ status: input.status ?? 'CREATE_COMPLETE' }) as unknown as AwsStack),
    complete: async () => ({
      configuration: configuration as unknown as AwsEc2ByocConfiguration,
      egressIp: '192.0.2.10',
    }),
  });
}
const fail = (code: AwsSetupError['code']) => () => {
  throw new AwsSetupError(code);
};

describe('awsEc2SetupValidation', () => {
  it('waits while the stack has not created the controller role', async () => {
    await expect(
      poll({ assume: async () => fail('byoc_aws_role_unavailable')() })
    ).resolves.toEqual({ state: 'waiting', reason: 'stack_missing' });
  });

  it('waits while the role cannot read the stack yet or the stack is still creating', async () => {
    await expect(poll({ read: fail('byoc_aws_stack_unavailable') })).resolves.toEqual({
      state: 'waiting',
      reason: 'stack_in_progress',
    });
    await expect(poll({ status: 'CREATE_IN_PROGRESS' })).resolves.toEqual({
      state: 'waiting',
      reason: 'stack_in_progress',
    });
  });

  it.each(['ROLLBACK_IN_PROGRESS', 'ROLLBACK_COMPLETE', 'CREATE_FAILED', 'DELETE_IN_PROGRESS'])(
    'reports a %s stack as failed at once',
    async status => {
      await expect(poll({ status })).rejects.toMatchObject({ code: 'byoc_aws_stack_failed' });
    }
  );

  it('connects a complete stack', async () => {
    await expect(poll({ status: 'CREATE_COMPLETE' })).resolves.toEqual({
      state: 'connected',
      configuration,
      egressIp: '192.0.2.10',
    });
  });

  it('keeps a trust-policy failure final', async () => {
    await expect(
      poll({ assume: async () => fail('byoc_aws_external_id_not_enforced')() })
    ).rejects.toMatchObject({ code: 'byoc_aws_external_id_not_enforced' });
  });
});

it('derives the controller role ARN that the template creates', () => {
  expect(
    awsEc2ControllerRoleArn({
      accountId: '123456789012',
      installation: '00000000-0000-4000-8000-000000000000',
    })
  ).toBe('arn:aws:iam::123456789012:role/kilo-controller-00000000-0000-4000-8000-000000000000');
});

describe('AWS setup outage reporting', () => {
  it('reports an unapproved image as a setup outage before the stack is read', () => {
    expect(() =>
      assertAwsEc2ApprovedImage(byocConfiguration, 'ami-0123456789abcdef0')
    ).not.toThrow();
    expect(thrown(() => assertAwsEc2ApprovedImage(byocConfiguration, 'ami-other'))).toMatchObject({
      code: 'byoc_aws_setup_unavailable',
    });
  });

  it('reports a failed customer stack with an approved image as a stack failure', () => {
    const failure = thrown(() =>
      assertAwsEc2Stack(
        { status: 'UPDATE_ROLLBACK_FAILED', outputs: {} } as unknown as AwsStack,
        byocConfiguration
      )
    );
    expect(failure).toMatchObject({ reason: 'byoc_aws_not_ready' });
    expect(awsEc2StackVerificationFailure(failure).code).toBe('byoc_aws_stack_unavailable');
  });

  it('keeps AWS-side stack, role and connection failures on the stack', () => {
    expect(
      awsEc2StackVerificationFailure(new ByocAwsProviderError('byoc_aws_stack_unavailable')).code
    ).toBe('byoc_aws_stack_unavailable');
    expect(
      awsEc2StackVerificationFailure(new ByocAwsProviderError('byoc_aws_forbidden')).code
    ).toBe('byoc_aws_stack_unavailable');
    expect(
      awsEc2StackVerificationFailure(new ByocAwsProviderError('byoc_aws_connection_changed')).code
    ).toBe('byoc_aws_stack_mismatch');
    expect(awsEc2StackVerificationFailure(new Error('socket hang up')).code).toBe(
      'byoc_aws_stack_unavailable'
    );
  });

  it('fails closed when the image allowlist cannot be read or is empty', async () => {
    const bundle = (secret?: string) =>
      ({
        ENVIRONMENT: 'production',
        STS: {
          getBundle: async () => ({
            status: 'ok',
            workload: 'cloud-agent-next',
            environment: 'production',
            etag: '"0123456789abcdef"',
            stale: false,
            fetchedAt: '2026-12-04T00:00:00.000Z',
            secrets:
              secret === undefined ? {} : { AWS_EC2_HOST_AMI_IDS: { value: secret, version: 1 } },
            missing: [],
          }),
        },
      }) as unknown as Env;
    await expect(awsEc2ApprovedImages(bundle())).rejects.toMatchObject({
      code: 'byoc_aws_setup_unavailable',
    });
    await expect(awsEc2ApprovedImages(bundle('  '))).rejects.toMatchObject({
      code: 'byoc_aws_setup_unavailable',
    });
    await expect(awsEc2ApprovedImages(bundle('ami-0123456789abcdef0'))).resolves.toBe(
      'ami-0123456789abcdef0'
    );
  });
});

describe('awsEc2SetupEnrollment over the STS bundle', () => {
  const owner = { userId: 'owner-1' };
  const sha = 'a'.repeat(64);
  const withoutBootstrap = {
    AWS_BYOC_KILO_ROLE_ARN: { value: 'arn:aws:iam::999999999999:role/kilo', version: 1 },
    AWS_EC2_BYOC_RELEASE: {
      value: JSON.stringify({
        format: 1,
        templateVersion: 1,
        imageId: 'ami-0123456789abcdef0',
        template: { bucket: 'kilo-releases', key: `${sha}/template.json`, sha256: sha },
        customerAccounts: ['999999999999'],
      }),
      version: 1,
    },
    AWS_EC2_HOST_AMI_IDS: { value: 'ami-0123456789abcdef0', version: 1 },
    AGENT_ENV_VARS_PRIVATE_KEY: { value: 'private key', version: 1 },
  };
  const granted = {
    AWS_BYOC_CREDENTIALS: {
      value: JSON.stringify({ accessKeyId: 'AKIABOOT0000000000', secretAccessKey: 'bootstrap' }),
      version: 1,
    },
    ...withoutBootstrap,
  };
  const bundleEnv = (secrets: Record<string, { value: string; version: number }>): Env =>
    ({
      ENVIRONMENT: 'production',
      BYOC_AWS_IDS: owner.userId,
      STS: {
        getBundle: async () => ({
          status: 'ok',
          workload: 'cloud-agent-next',
          environment: 'production',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: '2026-12-04T00:00:00.000Z',
          secrets,
          missing: [],
        }),
        mintTokens: async () => ({ status: 'unavailable', retryAfterSeconds: 1 }),
      },
    }) as unknown as Env;

  it('reports an enrolled owner as available from the bundle alone', async () => {
    await expect(awsEc2SetupEnrollment(bundleEnv(granted), owner)).resolves.toEqual({
      enrolled: true,
      available: true,
    });
  });

  it('reports an enrolled owner with no granted bootstrap principal as unavailable', async () => {
    await expect(awsEc2SetupEnrollment(bundleEnv(withoutBootstrap), owner)).resolves.toEqual({
      enrolled: true,
      available: false,
    });
  });

  it('reports an enrolled owner with a malformed Kilo role ARN as unavailable', async () => {
    await expect(
      awsEc2SetupEnrollment(
        bundleEnv({
          ...withoutBootstrap,
          AWS_BYOC_KILO_ROLE_ARN: { value: 'arn:aws:iam::kilo', version: 1 },
        }),
        owner
      )
    ).resolves.toEqual({ enrolled: true, available: false });
  });
});
