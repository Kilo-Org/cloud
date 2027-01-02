import { describe, expect, it } from 'vitest';
import { AWS_SETUP_UNAVAILABLE_CODE } from '@kilocode/app-shared/cloud-agent-error';
import { awsEc2ByocConfigurationSchema, sameAwsEc2StackIdentity } from './aws-ec2';
import {
  AWS_EC2_BYOC_PROVIDER,
  AWS_SETUP_ERRORS,
  awsByocConnectionQuerySchema,
  awsByocConnectionSchema,
  awsEc2ByocProviderSchema,
  awsEc2ByocReleaseSchema,
  awsEc2ConfigurationEnvelope,
  awsEc2SetupEnvelope,
  awsEc2SetupIntentSchema,
  awsSetupAccountIdSchema,
  awsSetupOwnerKey,
  awsSetupStackNameSchema,
  awsSetupTemplateVersionSchema,
} from './aws-onboarding';
import {
  awsInstructionsSchema,
  awsPublicConfigurationSchema,
  awsSetupRequestSchema,
  awsUpdateInstructionsSchema,
} from './aws-onboarding-api';

const hash = 'a'.repeat(64);
const publisher = '123456789012';
function intent() {
  return {
    format: 1,
    provider: 'aws-ec2',
    accountId: '999999999999',
    stackName: 'kilo-' + 'b'.repeat(32),
    externalId: 'c'.repeat(64),
    kiloRoleArn: `arn:aws:iam::${publisher}:role/kilo`,
    installation: '33333333-3333-4333-8333-333333333333',
    release: {
      format: 1,
      templateVersion: 1,
      imageId: 'ami-0123456789abcdef0',
      template: { bucket: 'kilo-releases', key: `aws/${hash}/template.ec2.json`, sha256: hash },
      customerAccounts: ['999999999999'],
    },
  };
}
describe('BYOC connection contract', () => {
  const ownerId = '00000000-0000-4000-8000-000000000001';
  const credentialId = '00000000-0000-4000-8000-000000000002';

  it('uses one canonical provider literal', () => {
    expect(AWS_EC2_BYOC_PROVIDER).toBe('aws-ec2');
    expect(awsEc2ByocProviderSchema.parse('aws-ec2')).toBe('aws-ec2');
    expect(awsEc2ByocProviderSchema.safeParse('gcp').success).toBe(false);
  });

  it('accepts valid queries and rejects invalid ones', () => {
    expect(
      awsByocConnectionQuerySchema.parse({
        provider: 'aws-ec2',
        organizationId: ownerId,
        credentialId,
      })
    ).toEqual({ provider: 'aws-ec2', organizationId: ownerId, credentialId });
    expect(
      awsByocConnectionQuerySchema.safeParse({ provider: 'gcp', organizationId: ownerId }).success
    ).toBe(false);
  });

  it('accepts valid connection payloads and remains non-strict', () => {
    expect(
      awsByocConnectionSchema.parse({
        credentialId,
        setupStatus: 'ready',
        credentialsEncrypted: 'value',
        organizationId: ownerId,
        extra: true,
      })
    ).toMatchObject({ credentialId, setupStatus: 'ready', organizationId: ownerId });
    expect(
      awsByocConnectionSchema.safeParse({
        credentialId,
        setupStatus: 'invalid',
        credentialsEncrypted: 'value',
        organizationId: ownerId,
      }).success
    ).toBe(false);
  });
});

describe('EC2 onboarding contract', () => {
  it('requires an immutable EC2 host image', () => {
    const value = intent();
    expect(awsEc2SetupIntentSchema.parse(value)).toEqual(value);
    expect(
      awsEc2ByocReleaseSchema.safeParse({ ...value.release, imageId: undefined }).success
    ).toBe(false);
  });
  it.each(['mutable-template', 'old-template', 'mutable-runtime', 'duplicate-account'])(
    'rejects %s',
    change => {
      const value = intent();
      if (change === 'mutable-template') value.release.template.key = 'aws/latest.json';
      if (change === 'old-template') value.release.templateVersion = 0;
      if (change === 'mutable-runtime') value.release.imageId = 'latest';
      if (change === 'duplicate-account') value.release.customerAccounts.push(value.accountId);
      expect(awsEc2SetupIntentSchema.safeParse(value).success).toBe(false);
    }
  );
  it('accepts a release with or without the legacy customerAccounts field', () => {
    const withAccounts = intent().release;
    expect(awsEc2ByocReleaseSchema.parse(withAccounts)).toEqual(withAccounts);
    const { customerAccounts: _legacy, ...withoutAccounts } = withAccounts;
    const parsed = awsEc2ByocReleaseSchema.parse(withoutAccounts);
    expect(parsed).toEqual(withoutAccounts);
    expect(parsed).not.toHaveProperty('customerAccounts');
  });
  it('accepts a setup intent for an account not in the legacy customerAccounts list', () => {
    const value = intent();
    value.accountId = '888888888888';
    expect(awsEc2SetupIntentSchema.parse(value)).toEqual(value);
  });
  it('accepts only EC2 setup requests and rejects a missing or retired provider', () => {
    const request = {
      action: 'enrollment',
      provider: 'aws-ec2',
      owner: { userId: 'oauth/provider/user' },
    };
    expect(awsSetupRequestSchema.parse(request)).toEqual(request);
    expect(awsSetupRequestSchema.safeParse({ ...request, provider: 'aws' }).success).toBe(false);
    const { provider: _provider, ...missing } = request;
    expect(awsSetupRequestSchema.safeParse(missing).success).toBe(false);
  });
  it('binds personal OAuth owners and generation independently', () => {
    const binding = {
      owner: { userId: 'oauth/provider/user' },
      credentialId: '11111111-1111-4111-8111-111111111111',
      generation: '22222222-2222-4222-8222-222222222222',
    };
    const aad = awsEc2SetupEnvelope(binding).aad;
    expect(awsSetupOwnerKey(binding.owner)).toBe('user:oauth/provider/user');
    expect(aad).toBe(
      'byoc-aws-ec2-setup:v1:user:oauth/provider/user:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222'
    );
    expect(awsEc2ConfigurationEnvelope(binding.owner, binding.credentialId).aad).toBe(
      'byoc-aws-ec2-configuration:v1:user:oauth/provider/user:11111111-1111-4111-8111-111111111111'
    );
    expect(awsSetupOwnerKey({ organizationId: '44444444-4444-4444-8444-444444444444' })).toBe(
      '44444444-4444-4444-8444-444444444444'
    );
    expect(
      awsEc2SetupEnvelope({ ...binding, generation: '33333333-3333-4333-8333-333333333333' }).aad
    ).not.toBe(aad);
    expect(
      awsEc2SetupEnvelope({
        ...binding,
        owner: { organizationId: '44444444-4444-4444-8444-444444444444' },
      }).aad
    ).not.toBe(aad);
    expect(awsEc2ConfigurationEnvelope(binding.owner, binding.credentialId).aad).not.toBe(aad);
  });

  it('requires proxyImageId for a Template v2 release and keeps the v1 shape unchanged', () => {
    const v2Release = awsEc2ByocReleaseSchema.parse({
      ...intent().release,
      templateVersion: 2,
      proxyImageId: 'ami-fedcba98765432100',
    });
    expect(v2Release.templateVersion).toBe(2);
    expect(v2Release.proxyImageId).toBe('ami-fedcba98765432100');
    expect(
      awsEc2ByocReleaseSchema.safeParse({ ...intent().release, templateVersion: 2 }).success
    ).toBe(false);
    const v1Release = awsEc2ByocReleaseSchema.parse({ ...intent().release, templateVersion: 1 });
    expect(v1Release.templateVersion).toBe(1);
    expect(v1Release).not.toHaveProperty('proxyImageId');
    expect(
      awsEc2ByocReleaseSchema.safeParse({ ...intent().release, templateVersion: 3 }).success
    ).toBe(false);

    const base = awsEc2ByocConfigurationSchema.parse({
      region: 'us-east-1',
      roleArn: 'arn:aws:iam::123456789012:role/kilo-controller-test',
      externalId: 'c'.repeat(64),
      stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/kilo-test/1234',
      bucket: 'kilo-artifacts',
      templateVersion: 1,
      subnetId: 'subnet-0123456789abcdef0',
      securityGroupId: 'sg-0123456789abcdef0',
      imageId: 'ami-0123456789abcdef0',
      launchTemplateId: 'lt-0123456789abcdef0',
      launchTemplateVersion: 4,
      installation: '33333333-3333-4333-8333-333333333333',
      egressAllocationId: 'eipalloc-0123456789abcdef0',
      egressIp: '203.0.113.10',
      kmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-4333-8444-555555555555',
    });
    const updated = awsEc2ByocConfigurationSchema.parse({
      ...base,
      templateVersion: 2,
      imageId: 'ami-fedcba98765432100',
      launchTemplateVersion: 7,
    });
    expect(sameAwsEc2StackIdentity(base, updated)).toBe(true);
    expect(
      sameAwsEc2StackIdentity(base, {
        ...updated,
        egressAllocationId: 'eipalloc-fedcba98765432100',
      })
    ).toBe(false);
    expect(
      sameAwsEc2StackIdentity(base, {
        ...updated,
        subnetId: 'subnet-fedcba98765432100',
      })
    ).toBe(false);
    // KMS key from another AWS account must be rejected.
    expect(
      awsEc2ByocConfigurationSchema.safeParse({
        ...base,
        kmsKeyArn: 'arn:aws:kms:us-east-1:999999999999:key/11111111-2222-4333-8444-555555555555',
      }).success
    ).toBe(false);
  });

  it('uses shared AWS onboarding account, stack, and template-version bounds', () => {
    expect(awsSetupAccountIdSchema.safeParse('999999999999').success).toBe(true);
    expect(awsSetupAccountIdSchema.safeParse('99999999999').success).toBe(false);
    expect(awsSetupAccountIdSchema.safeParse('99999999999a').success).toBe(false);
    expect(awsSetupStackNameSchema.safeParse('kilo-' + 'b'.repeat(32)).success).toBe(true);
    expect(awsSetupStackNameSchema.safeParse('kilo-' + 'B'.repeat(32)).success).toBe(false);
    expect(awsSetupStackNameSchema.safeParse('bad-stack').success).toBe(false);
    expect(awsSetupTemplateVersionSchema.safeParse(0).success).toBe(true);
    expect(awsSetupTemplateVersionSchema.safeParse(-1).success).toBe(false);
    expect(awsSetupTemplateVersionSchema.safeParse(1.5).success).toBe(false);

    const instructions = {
      launchUrl: 'https://console.aws.amazon.com/cloudformation/home#/stacks/new',
      accountId: '999999999999',
      stackName: 'bad-stack',
      templateVersion: 1,
    };
    expect(awsInstructionsSchema.safeParse(instructions).success).toBe(false);
    expect(
      awsPublicConfigurationSchema.safeParse({
        roleArn: 'arn:aws:iam::123456789012:role/kilo-controller-test',
        stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/kilo-test/1234',
        region: 'us-east-1',
        templateVersion: 0,
        accountId: '123',
        egressIp: '203.0.113.10',
      }).success
    ).toBe(false);
  });

  it('rejects malformed stack names in instructions and update_instructions responses', () => {
    expect(
      awsInstructionsSchema.safeParse({
        launchUrl: 'https://console.aws.amazon.com/cloudformation/home#/stacks/new',
        accountId: '999999999999',
        stackName: 'bad-stack',
        templateVersion: 1,
      }).success
    ).toBe(false);

    const updateInstructions = {
      stackName: 'bad-stack',
      stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/kilo-test/1234',
      region: 'us-east-1',
      accountId: '999999999999',
      stackStatus: 'CREATE_COMPLETE',
      rolledBack: false,
      updateAvailable: false,
      requiresStagedMigration: false,
      currentTemplateVersion: 1,
      latestTemplateVersion: 1,
      currentHostAmiId: 'ami-0123456789abcdef0',
      latestHostAmiId: 'ami-0123456789abcdef0',
      tierSupport: 'supported',
      egressAllocationId: 'eipalloc-0123456789abcdef0',
      egressIp: '203.0.113.10',
      proxy: { connected: true },
      templateUrl: 'https://example.com/template.json',
      consoleUrl: 'https://console.aws.amazon.com/cloudformation',
    };
    expect(awsUpdateInstructionsSchema.safeParse(updateInstructions).success).toBe(false);
    expect(
      awsUpdateInstructionsSchema.safeParse({
        ...updateInstructions,
        stackName: 'kilo-' + 'b'.repeat(32),
      }).success
    ).toBe(true);
    expect(
      awsUpdateInstructionsSchema.safeParse({
        ...updateInstructions,
        stackName: 'kilo-' + 'b'.repeat(32),
        accountId: '123',
      }).success
    ).toBe(false);
  });

  it('maps the shared AWS setup unavailable code to the outage message', () => {
    expect(AWS_SETUP_UNAVAILABLE_CODE).toBe('byoc_aws_setup_unavailable');
    expect(AWS_SETUP_ERRORS[AWS_SETUP_UNAVAILABLE_CODE]).toBe(
      'AWS setup is unavailable. Try again later.'
    );
  });

  it('validates update_instructions and disconnect setup requests', () => {
    const binding = {
      owner: { userId: 'user-1' },
      credentialId: '11111111-1111-4111-8111-111111111111',
      generation: '22222222-2222-4222-8222-222222222222',
      provider: 'aws-ec2' as const,
      envelope: { encrypted: true },
      roleArn: 'arn:aws:iam::123456789012:role/kilo-controller-test',
    };
    expect(awsSetupRequestSchema.parse({ ...binding, action: 'update_instructions' }).action).toBe(
      'update_instructions'
    );
    expect(awsSetupRequestSchema.parse({ ...binding, action: 'disconnect' }).action).toBe(
      'disconnect'
    );
    expect(awsSetupRequestSchema.parse({ ...binding, action: 'revalidate' })).toMatchObject({
      action: 'revalidate',
    });
    // The deployed web app's connection check sends exactly these fields; a new field would break it.
    expect(
      awsSetupRequestSchema.safeParse({
        ...binding,
        action: 'revalidate',
        expectedEgressIp: '203.0.113.10',
      }).success
    ).toBe(false);
  });
});
