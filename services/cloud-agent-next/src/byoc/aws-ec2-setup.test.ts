import { describe, expect, it } from 'vitest';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import { awsEc2ControllerRoleArn, awsEc2SetupValidation } from './aws-ec2-setup.js';
import { AwsSetupError } from './aws-errors.js';

const configuration = { roleArn: 'arn:aws:iam::123456789012:role/kilo-controller-x' };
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
