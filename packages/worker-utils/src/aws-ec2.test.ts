import { describe, expect, it } from 'vitest';
import { awsRoleArnAccountId } from './aws-byoc';
import {
  awsEc2HostObjectKey,
  awsEc2ImageIdSchema,
  parseAwsEc2HostObjectKey,
  type AwsEc2HostObjectIdentity,
} from './aws-ec2';

const identity: AwsEc2HostObjectIdentity = {
  kind: 'launch',
  region: 'us-east-1',
  accountId: '123456789012',
  instanceId: 'i-0123456789abcdef0',
  allocationId: '11111111-1111-4111-8111-111111111111',
};

describe('AWS EC2 host object keys', () => {
  it('renders the exact allocation-scoped key for launch and clean-stop markers', () => {
    expect(awsEc2HostObjectKey(identity)).toBe(
      'kilo/launch/arn:aws:ec2:us-east-1:123456789012:instance/i-0123456789abcdef0/11111111-1111-4111-8111-111111111111.json'
    );
    expect(awsEc2HostObjectKey({ ...identity, kind: 'stopped' })).toBe(
      'kilo/stopped/arn:aws:ec2:us-east-1:123456789012:instance/i-0123456789abcdef0/11111111-1111-4111-8111-111111111111.json'
    );
  });

  it('accepts only 8 or 17 hex character image IDs', () => {
    expect(awsEc2ImageIdSchema.safeParse('ami-0123abcd').success).toBe(true);
    expect(awsEc2ImageIdSchema.safeParse('ami-0123456789abcdef0').success).toBe(true);
    for (const bad of [
      'ami-0123456',
      'ami-012345678',
      'ami-0123456789abcde',
      'ami-0123456789abcdef',
      'ami-0123456789abcdef01',
      'AMI-01234567',
      'i-01234567',
    ]) {
      expect(awsEc2ImageIdSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('round-trips its own keys and rejects malformed keys', () => {
    expect(parseAwsEc2HostObjectKey(awsEc2HostObjectKey(identity))).toEqual(identity);
    for (const key of [
      'proxy/private/ca.key',
      'kilo/launch/../other.json',
      awsEc2HostObjectKey(identity).replace('us-east-1', 'us_west_2'),
      awsEc2HostObjectKey(identity).replace(identity.allocationId, '1'.repeat(36)),
      awsEc2HostObjectKey(identity).replace('.json', ''),
    ]) {
      expect(parseAwsEc2HostObjectKey(key)).toBeNull();
    }
  });
});

describe('AWS role ARN account IDs', () => {
  it('extracts the 12-digit account and fails closed for malformed ARNs', () => {
    expect(awsRoleArnAccountId('arn:aws:iam::123456789012:role/customer')).toBe('123456789012');
    for (const roleArn of [
      'arn:aws:iam::12345678901:role/customer',
      'arn:aws:iam::123456789012:user/customer',
      'arn:aws:iam::123456789012:role/',
      '',
    ]) {
      expect(awsRoleArnAccountId(roleArn)).toBeNull();
    }
  });
});
