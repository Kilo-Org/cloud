import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  encryptKeyedEnvelope,
  encryptWithPublicKey,
  EncryptionFormatError,
  GcpKmsFormatError,
  GcpKmsRejectedError,
  parseKeyedEnvelope,
  type GcpFederatedBinding,
} from '@kilocode/encryption';
import {
  awsEc2ConfigurationEnvelope,
  awsEc2PutSecretAad,
  awsEc2SetupEnvelope,
  type AwsEc2SetupIntent,
} from '@kilocode/worker-utils/aws-onboarding';
import { awsUpdateInstructionsSchema } from '@kilocode/worker-utils/aws-onboarding-api';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import type { Env } from '../types.js';
import {
  assertAwsEc2ApprovedImage,
  awsEc2ApprovedImages,
  awsEc2ControllerRoleArn,
  awsEc2DraftConfiguration,
  awsEc2SetupEnrollment,
  awsEc2SetupValidation,
  awsEc2StackVerificationFailure,
  buildAwsEc2ChangeSetCommand,
  createAwsEc2SetupIntent,
  createAwsEc2SetupService,
  openAwsEc2PutSecretValue,
} from './aws-ec2-setup.js';
import { cloudAgentEnvelopeKeys } from '../kms-envelope.js';
import { logger } from '../logger.js';
import { fakeKmsBinding } from '../../test/helpers/fake-kms.js';
import { assertAwsEc2Stack } from './aws-ec2-stack.js';
import { AwsSetupError, ByocAwsProviderError } from './aws-errors.js';
import { ALL_ORGANIZATIONS } from './owner.js';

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
async function requestBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (typeof init?.body === 'string') return init.body;
  if (input instanceof Request) return input.clone().text();
  if (init?.body instanceof URLSearchParams) return init.body.toString();
  return '';
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('openAwsEc2PutSecretValue', () => {
  const owner = { organizationId: '11111111-1111-4111-8111-111111111111' };
  const previous = {
    installation: '33333333-3333-4333-8333-333333333333',
    parameter:
      '/kilo/33333333-3333-4333-8333-333333333333/secrets/44444444-4444-4444-8444-444444444444',
    version: 2,
  };
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  it.each([
    ['a new secret', undefined],
    ['an existing secret', previous],
  ])('opens a KMS value for %s without the RSA key', async (_label, ref) => {
    const kms = fakeKmsBinding();
    const sealed = await kms.seal(
      'byoc-credentials',
      'network-value',
      awsEc2PutSecretAad(owner, ref)
    );
    await expect(
      openAwsEc2PutSecretValue({
        keys: cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'byoc-credentials'),
        owner,
        previous: ref,
        sealed,
      })
    ).resolves.toBe('network-value');
  });

  it('opens a legacy value with the RSA key and no AAD', async () => {
    await expect(
      openAwsEc2PutSecretValue({
        keys: cloudAgentEnvelopeKeys(
          { AGENT_ENV_VARS_PRIVATE_KEY: pair.privateKey },
          'byoc-credentials'
        ),
        owner,
        previous,
        sealed: encryptWithPublicKey('network-value', pair.publicKey),
      })
    ).resolves.toBe('network-value');
  });

  it('refuses a legacy value without reading the RSA key when KMS is bound', async () => {
    const kms = fakeKmsBinding();
    const readKey = vi.fn(() => pair.privateKey);
    const env = {
      KMS_GCP: kms.binding,
      get AGENT_ENV_VARS_PRIVATE_KEY() {
        return readKey();
      },
    };
    await expect(
      openAwsEc2PutSecretValue({
        keys: cloudAgentEnvelopeKeys(env, 'byoc-credentials'),
        owner,
        previous,
        sealed: encryptWithPublicKey('network-value', pair.publicKey),
      })
    ).rejects.toBeInstanceOf(EncryptionFormatError);
    expect(readKey).not.toHaveBeenCalled();
    expect(kms.calls).toEqual([]);
  });

  it('refuses a KMS value sealed for another owner or secret', async () => {
    const kms = fakeKmsBinding();
    const keys = cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'byoc-credentials');
    const forOtherOwner = await kms.seal(
      'byoc-credentials',
      'network-value',
      awsEc2PutSecretAad({ organizationId: '22222222-2222-4222-8222-222222222222' }, previous)
    );
    const forNewSecret = await kms.seal(
      'byoc-credentials',
      'network-value',
      awsEc2PutSecretAad(owner, undefined)
    );
    await expect(
      openAwsEc2PutSecretValue({
        keys,
        owner,
        previous,
        sealed: forOtherOwner,
      })
    ).rejects.toBeInstanceOf(GcpKmsRejectedError);
    await expect(
      openAwsEc2PutSecretValue({
        keys,
        owner,
        previous,
        sealed: forNewSecret,
      })
    ).rejects.toBeInstanceOf(GcpKmsRejectedError);
  });

  it('refuses a tampered KMS value without trying the RSA key', async () => {
    const kms = fakeKmsBinding();
    const sealed = await kms.seal(
      'byoc-credentials',
      'network-value',
      awsEc2PutSecretAad(owner, previous)
    );
    await expect(
      openAwsEc2PutSecretValue({
        keys: cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'byoc-credentials'),
        owner,
        previous,
        sealed: { ...sealed, iv: 'AAAA' },
      })
    ).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(kms.calls).toEqual([]);
  });
});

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

it('builds a v2 Change Set command that preserves every customer-chosen parameter', () => {
  const cmd = buildAwsEc2ChangeSetCommand({
    region: 'us-east-1',
    stackName: 'kilo-test-stack',
    templateUrl: 'https://kilo-releases.s3.us-east-1.amazonaws.com/v2/template.ec2.json',
  });
  expect(cmd).toContain('aws cloudformation create-change-set');
  expect(cmd).toContain('ParameterKey=ExternalId,UsePreviousValue=true');
  expect(cmd).toContain('ParameterKey=EgressAllocationId,UsePreviousValue=true');
  expect(cmd).toContain('ParameterKey=HostAmiId,UsePreviousValue=true');
  expect(cmd).toContain('ParameterKey=ProxyAmiId,UsePreviousValue=true');
  // A routine update must not revert a signed proxy release or resize the customer's proxy.
  expect(cmd).toContain('ParameterKey=ProxyRelease,UsePreviousValue=true');
  expect(cmd).toContain('ParameterKey=ProxyInstanceType,UsePreviousValue=true');
  expect(cmd).not.toContain('PermissionsBoundaryArn');
  expect(cmd).not.toContain('****');

  const boundedCmd = buildAwsEc2ChangeSetCommand({
    region: 'us-east-1',
    stackName: 'kilo-test-stack',
    templateUrl: 'https://kilo-releases.s3.us-east-1.amazonaws.com/v2/template.ec2.json',
    preservePermissionsBoundary: true,
  });
  expect(boundedCmd).toContain('ParameterKey=PermissionsBoundaryArn,UsePreviousValue=true');
});

describe('awsEc2StackVerificationFailure', () => {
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
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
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

describe('AWS EC2 setup in production', () => {
  const owner = { userId: 'owner-1' };
  const sha = 'a'.repeat(64);
  const nextAmi = 'ami-00000000000000002';
  const nextRelease = {
    format: 1,
    templateVersion: 2,
    imageId: nextAmi,
    proxyImageId: nextAmi,
    template: { bucket: 'kilo-releases', key: `${sha}/template.json`, sha256: sha },
  };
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
      KMS_GCP: fakeKmsBinding().binding,
      BYOC_AWS_IDS: owner.userId,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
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

  it('uses the Wrangler release and preserves the previous host image alongside it', async () => {
    const oldAmi = 'ami-0123456789abcdef0';
    const env = {
      ...bundleEnv(granted),
      AWS_EC2_BYOC_CONFIG: { approvedHostAmiIds: [nextAmi], release: nextRelease },
    };
    await expect(awsEc2ApprovedImages(env)).resolves.toBe(`${oldAmi},${nextAmi}`);
    const binding = { owner, credentialId: crypto.randomUUID(), generation: crypto.randomUUID() };
    await expect(createAwsEc2SetupIntent(env, binding, '123456789012')).resolves.toMatchObject({
      release: nextRelease,
    });
  });

  it('keeps verification available when the Wrangler release names an unapproved image', async () => {
    const oldAmi = 'ami-0123456789abcdef0';
    const env = {
      ...bundleEnv(granted),
      AWS_EC2_BYOC_CONFIG: { approvedHostAmiIds: ['ami-00000000000000003'], release: nextRelease },
    };
    await expect(awsEc2SetupEnrollment(env, owner)).resolves.toEqual({
      enrolled: true,
      available: false,
    });
    await expect(awsEc2ApprovedImages(env)).resolves.toBe(`${oldAmi},ami-00000000000000003`);
  });

  it('rejects a partial Wrangler config even when the legacy bundle is complete', async () => {
    const env = { ...bundleEnv(granted), AWS_EC2_BYOC_CONFIG: { release: nextRelease } };
    await expect(awsEc2ApprovedImages(env)).rejects.toMatchObject({
      code: 'byoc_aws_setup_unavailable',
    });
  });

  it('uses Wrangler approvals when the legacy list is absent from an available bundle', async () => {
    const env = {
      ...bundleEnv({}),
      AWS_EC2_BYOC_CONFIG: { approvedHostAmiIds: [nextAmi], release: nextRelease },
    };
    await expect(awsEc2ApprovedImages(env)).resolves.toBe(nextAmi);
  });

  it('restores the legacy offer without dropping the new host approval', async () => {
    const oldAmi = 'ami-0123456789abcdef0';
    const env = {
      ...bundleEnv(granted),
      AWS_EC2_BYOC_CONFIG: { approvedHostAmiIds: [nextAmi], release: 'legacy' },
    };
    const binding = { owner, credentialId: crypto.randomUUID(), generation: crypto.randomUUID() };
    await expect(createAwsEc2SetupIntent(env, binding, '123456789012')).resolves.toMatchObject({
      release: { imageId: oldAmi },
    });
    await expect(awsEc2ApprovedImages(env)).resolves.toBe(`${oldAmi},${nextAmi}`);
  });

  it('reports setup available with the KMS_GCP binding and no RSA key', async () => {
    await expect(awsEc2SetupEnrollment(bundleEnv(granted), owner)).resolves.toEqual({
      enrolled: true,
      available: true,
    });
  });

  it('reports setup unavailable with neither the KMS_GCP binding nor the RSA key', async () => {
    const env = { ...bundleEnv(granted), KMS_GCP: undefined };
    await expect(awsEc2SetupEnrollment(env, owner)).resolves.toEqual({
      enrolled: true,
      available: false,
    });
  });

  it('reports setup unavailable in production without KMS even when a legacy RSA key is configured', async () => {
    const env = {
      ...bundleEnv(granted),
      KMS_GCP: undefined,
      AGENT_ENV_VARS_PRIVATE_KEY: 'synthetic-legacy-rsa-key',
    };
    await expect(awsEc2SetupEnrollment(env, owner)).resolves.toEqual({
      enrolled: true,
      available: false,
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
          ...granted,
          AWS_BYOC_KILO_ROLE_ARN: { value: 'arn:aws:iam::kilo', version: 1 },
        }),
        owner
      )
    ).resolves.toEqual({ enrolled: true, available: false });
  });

  it('enrolls any organization under an organization-only allowlist', async () => {
    const env = { ...bundleEnv(granted), BYOC_AWS_IDS: ALL_ORGANIZATIONS } as Env;
    await expect(
      awsEc2SetupEnrollment(env, { organizationId: '11111111-1111-4111-8111-111111111111' })
    ).resolves.toEqual({ enrolled: true, available: true });
  });

  it('keeps a personal account out of an organization-only allowlist', async () => {
    const env = { ...bundleEnv(granted), BYOC_AWS_IDS: ALL_ORGANIZATIONS } as Env;
    await expect(awsEc2SetupEnrollment(env, owner)).resolves.toEqual({
      enrolled: false,
      available: false,
    });
  });
});

describe('fresh v2 stack DO pre-configuration before CREATE_COMPLETE', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function sealedSetupFixture() {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const templateBody = JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09' });
    const sha256 = createHash('sha256').update(templateBody).digest('hex');
    const credentialId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const accountId = '123456789012';
    const owner = { userId: 'owner-1' };
    const binding = { owner, credentialId, generation };
    const kiloRoleArn = 'arn:aws:iam::999999999999:role/kilo';
    const intent: AwsEc2SetupIntent = {
      format: 1,
      provider: 'aws-ec2',
      accountId,
      stackName: `kilo-${credentialId.replaceAll('-', '').toLowerCase()}`,
      externalId: 'a'.repeat(64),
      kiloRoleArn,
      installation: generation,
      release: {
        format: 1,
        templateVersion: 2,
        imageId: 'ami-0123456789abcdef0',
        proxyImageId: 'ami-00000000000000003',
        template: { bucket: 'kilo-releases', key: `${sha256}/template.json`, sha256 },
        customerAccounts: [accountId],
      },
    };
    const purpose = awsEc2SetupEnvelope(binding);
    const envelope = parseKeyedEnvelope(
      encryptKeyedEnvelope(
        JSON.stringify(intent),
        purpose.scheme,
        { keyId: purpose.keyId, publicKeyPem: publicKey },
        purpose.aad
      ),
      purpose.scheme
    );
    const configure = vi.fn(async () => true);
    const disconnect = vi.fn(async () => {});
    const getByName = vi.fn(() => ({ configure, disconnect }));
    const env = {
      BYOC_AWS_IDS: owner.userId,
      WORKER_URL: 'https://worker.example.com',
      AWS_BYOC_KILO_ROLE_ARN: kiloRoleArn,
      AWS_BYOC_CREDENTIALS: JSON.stringify({
        accessKeyId: 'TESTBOOTSTRAP00001',
        secretAccessKey: 'bootstrap-secret',
      }),
      AWS_EC2_HOST_AMI_IDS: 'ami-0123456789abcdef0',
      AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
      AWS_STACK_PROXY: { getByName },
    } as unknown as Env;
    return { binding, envelope, intent, templateBody, env, getByName, configure, disconnect };
  }

  it('rejects a persisted legacy draft before reading the RSA key or configuring AWS', async () => {
    const f = sealedSetupFixture();
    const kms = fakeKmsBinding();
    const readKey = vi.fn(() => f.env.AGENT_ENV_VARS_PRIVATE_KEY);
    const service = createAwsEc2SetupService({
      ...f.env,
      KMS_GCP: kms.binding,
      get AGENT_ENV_VARS_PRIVATE_KEY() {
        return readKey();
      },
    });

    await expect(service.instructions(f.binding, f.envelope)).rejects.toMatchObject({
      code: 'byoc_aws_setup_changed',
    });
    expect(readKey).not.toHaveBeenCalled();
    expect(f.getByName).not.toHaveBeenCalled();
    expect(kms.calls).toEqual([]);
  });

  it('configures AwsStackProxy from the trusted setup intent during instructions and CREATE_IN_PROGRESS validate, and disconnects on stack failure', async () => {
    const f = sealedSetupFixture();
    let stackStatus: 'missing' | 'CREATE_IN_PROGRESS' | 'ROLLBACK_COMPLETE' = 'CREATE_IN_PROGRESS';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('kilo-releases.s3.us-east-1.amazonaws.com')) {
          return new Response(f.templateBody, { status: 200 });
        }
        if (url.includes('sts.us-east-1.amazonaws.com')) {
          const bodyText =
            typeof init?.body === 'string'
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : '';
          if (
            bodyText.includes('kilo-controller-') &&
            (stackStatus === 'missing' || !bodyText.includes(`ExternalId=${f.intent.externalId}`))
          ) {
            return new Response(
              '<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>',
              { status: 403 }
            );
          }
          return new Response(
            `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIA0000000000000000</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
            { status: 200 }
          );
        }
        if (url.includes('cloudformation.us-east-1.amazonaws.com')) {
          return new Response(
            `<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks><member><StackId>arn:aws:cloudformation:us-east-1:${f.intent.accountId}:stack/${f.intent.stackName}/1234</StackId><StackName>${f.intent.stackName}</StackName><StackStatus>${stackStatus}</StackStatus></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`,
            { status: 200 }
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      })
    );

    const service = createAwsEc2SetupService(f.env);

    // instructions() must configure the DO before handing the CloudFormation launch URL to the user.
    const launch = await service.instructions(f.binding, f.envelope);
    expect(launch.templateVersion).toBe(2);
    expect(f.getByName).toHaveBeenCalledWith(f.intent.installation);
    expect(f.configure).toHaveBeenCalledWith({
      region: 'us-east-1',
      accountId: f.intent.accountId,
    });

    // validate() must also configure the DO before returning early on CREATE_IN_PROGRESS.
    f.configure.mockClear();
    await expect(service.validate(f.binding, f.envelope)).resolves.toEqual({
      state: 'waiting',
      reason: 'stack_in_progress',
    });
    expect(f.configure).toHaveBeenCalledWith({
      region: 'us-east-1',
      accountId: f.intent.accountId,
    });
    expect(f.disconnect).not.toHaveBeenCalled();

    // A rolled-back draft stack must disconnect/clear the pre-configured DO.
    stackStatus = 'ROLLBACK_COMPLETE';
    await expect(service.validate(f.binding, f.envelope)).rejects.toMatchObject({
      code: 'byoc_aws_stack_failed',
    });
    expect(f.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('updateInstructions staged v1->v2 migration gate', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function sealedConnectedFixture(
    templateVersion: 1 | 2,
    options: {
      latestImageId?: string;
      hostAmiParameter?: string;
      proxyAmiId?: string;
      proxyAmiParameter?: string;
      latestProxyImageId?: string;
      releaseTemplateVersion?: 1 | 2;
      releaseCustomers?: string[];
      liveEgressAllocationId?: string;
      permissionsBoundaryArn?: string;
      addressAssociationId?: string;
    } = {}
  ) {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const templateBody = JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09' });
    const sha256 = createHash('sha256').update(templateBody).digest('hex');
    const credentialId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const accountId = '123456789012';
    const owner = { userId: 'owner-1' };
    const binding = { owner, credentialId, generation };
    const stackName = `kilo-${credentialId.replaceAll('-', '').toLowerCase()}`;
    const roleArn = `arn:aws:iam::${accountId}:role/kilo-controller-${generation}`;
    const stackId = `arn:aws:cloudformation:us-east-1:${accountId}:stack/${stackName}/1234`;
    const currentAmi = 'ami-0123456789abcdef0';
    const latestAmi = options.latestImageId ?? 'ami-fedcba98765432100';
    const liveEgressAllocationId = options.liveEgressAllocationId ?? 'eipalloc-0123456789abcdef0';
    const addressAssociationId = options.addressAssociationId ?? 'eipassoc-0123456789abcdef0';
    const addressAssociation = addressAssociationId
      ? `<associationId>${addressAssociationId}</associationId>`
      : '';
    const hostAmiParameter = options.hostAmiParameter ?? '';
    const proxyAmiId = options.proxyAmiId;
    const proxyAmiParameter = options.proxyAmiParameter ?? '';
    const proxyParameter =
      proxyAmiId === undefined
        ? ''
        : `<member><ParameterKey>ProxyAmiId</ParameterKey><ParameterValue>${proxyAmiParameter}</ParameterValue></member>`;
    const permissionsBoundaryParameter =
      options.permissionsBoundaryArn === undefined
        ? ''
        : `<member><ParameterKey>PermissionsBoundaryArn</ParameterKey><ParameterValue>${options.permissionsBoundaryArn}</ParameterValue></member>`;
    const proxyOutput =
      proxyAmiId === undefined
        ? ''
        : `<member><OutputKey>ProxyAmiId</OutputKey><OutputValue>${proxyAmiId}</OutputValue></member>`;
    const config = {
      region: 'us-east-1' as const,
      roleArn,
      externalId: 'a'.repeat(64),
      stackId,
      bucket: `kilo-${accountId}-artifacts`,
      templateVersion,
      subnetId: 'subnet-0123456789abcdef0',
      securityGroupId: 'sg-0123456789abcdef0',
      imageId: currentAmi,
      launchTemplateId: 'lt-0123456789abcdef0',
      launchTemplateVersion: 1,
      installation: generation,
      egressAllocationId: 'eipalloc-0123456789abcdef0',
      egressIp: '203.0.113.10',
    };
    const purpose = awsEc2ConfigurationEnvelope(owner, credentialId);
    const envelope = parseKeyedEnvelope(
      encryptKeyedEnvelope(
        JSON.stringify(config),
        purpose.scheme,
        { keyId: purpose.keyId, publicKeyPem: publicKey },
        purpose.aad
      ),
      purpose.scheme
    );
    const configure = vi.fn(async () => true);
    const disconnect = vi.fn(async () => {});
    const env = {
      BYOC_AWS_IDS: owner.userId,
      WORKER_URL: 'https://worker.example.com',
      AWS_BYOC_KILO_ROLE_ARN: 'arn:aws:iam::999999999999:role/kilo',
      AWS_BYOC_CREDENTIALS: JSON.stringify({
        accessKeyId: 'TESTBOOTSTRAP00001',
        secretAccessKey: 'bootstrap-secret',
      }),
      AWS_EC2_HOST_AMI_IDS: `${currentAmi},${latestAmi}`,
      AWS_EC2_BYOC_RELEASE: JSON.stringify({
        format: 1,
        templateVersion: options.releaseTemplateVersion ?? 2,
        imageId: latestAmi,
        ...((options.releaseTemplateVersion ?? 2) >= 2
          ? { proxyImageId: options.latestProxyImageId ?? 'ami-00000000000000003' }
          : {}),
        template: { bucket: 'kilo-releases', key: `${sha256}/template.json`, sha256 },
        customerAccounts: options.releaseCustomers ?? [accountId],
      }),
      AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
      AWS_STACK_PROXY: {
        getByName: vi.fn(() => ({
          configure,
          disconnect,
          status: vi.fn(async () => ({
            connected: true,
            proxyVersion: 'baked',
            protocolVersion: 2,
          })),
        })),
      },
    } as unknown as Env;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('kilo-releases.s3.us-east-1.amazonaws.com')) {
          return new Response(templateBody, { status: 200 });
        }
        if (url.includes('sts.us-east-1.amazonaws.com')) {
          const bodyText =
            typeof init?.body === 'string'
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : '';
          if (
            bodyText.includes('kilo-controller-') &&
            !bodyText.includes(`ExternalId=${config.externalId}`)
          ) {
            return new Response(
              '<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>',
              { status: 403 }
            );
          }
          return new Response(
            `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIA0000000000000000</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
            { status: 200 }
          );
        }
        if (url.includes('cloudformation.us-east-1.amazonaws.com')) {
          return new Response(
            `<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks><member><StackId>${stackId}</StackId><StackName>${stackName}</StackName><StackStatus>CREATE_COMPLETE</StackStatus><Parameters><member><ParameterKey>KiloRoleArn</ParameterKey><ParameterValue>arn:aws:iam::999999999999:role/kilo</ParameterValue></member><member><ParameterKey>ExternalId</ParameterKey><ParameterValue>${config.externalId}</ParameterValue></member><member><ParameterKey>InstallationId</ParameterKey><ParameterValue>${generation}</ParameterValue></member><member><ParameterKey>KiloOrigin</ParameterKey><ParameterValue>https://worker.example.com</ParameterValue></member><member><ParameterKey>HostAmiId</ParameterKey><ParameterValue>${hostAmiParameter}</ParameterValue></member>${proxyParameter}<member><ParameterKey>ProxyRelease</ParameterKey><ParameterValue>signed-release</ParameterValue></member><member><ParameterKey>ProxyInstanceType</ParameterKey><ParameterValue>t3.large</ParameterValue></member><member><ParameterKey>EgressAllocationId</ParameterKey><ParameterValue>${liveEgressAllocationId}</ParameterValue></member>${permissionsBoundaryParameter}</Parameters><Outputs><member><OutputKey>Provider</OutputKey><OutputValue>aws-ec2</OutputValue></member><member><OutputKey>ControllerRoleArn</OutputKey><OutputValue>${roleArn}</OutputValue></member><member><OutputKey>ArtifactBucket</OutputKey><OutputValue>${config.bucket}</OutputValue></member><member><OutputKey>TemplateVersion</OutputKey><OutputValue>${templateVersion}</OutputValue></member><member><OutputKey>SandboxTierSupport</OutputKey><OutputValue>1</OutputValue></member><member><OutputKey>PrivateSubnetId</OutputKey><OutputValue>${config.subnetId}</OutputValue></member><member><OutputKey>HostSecurityGroupId</OutputKey><OutputValue>${config.securityGroupId}</OutputValue></member><member><OutputKey>HostAmiId</OutputKey><OutputValue>${currentAmi}</OutputValue></member><member><OutputKey>LaunchTemplateId</OutputKey><OutputValue>${config.launchTemplateId}</OutputValue></member><member><OutputKey>LaunchTemplateVersion</OutputKey><OutputValue>1</OutputValue></member><member><OutputKey>InstallationId</OutputKey><OutputValue>${generation}</OutputValue></member><member><OutputKey>EgressAllocationId</OutputKey><OutputValue>${liveEgressAllocationId}</OutputValue></member>${proxyOutput}</Outputs></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`,
            { status: 200 }
          );
        }
        if (url.includes('ec2.us-east-1.amazonaws.com')) {
          const body =
            typeof init?.body === 'string'
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : '';
          if (body.includes('Action=DescribeLaunchTemplateVersions')) {
            return new Response(
              `<DescribeLaunchTemplateVersionsResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><launchTemplateVersionSet><item><launchTemplateId>${config.launchTemplateId}</launchTemplateId><versionNumber>1</versionNumber><launchTemplateData><imageId>${currentAmi}</imageId><instanceType>m7i.large</instanceType><instanceInitiatedShutdownBehavior>stop</instanceInitiatedShutdownBehavior><metadataOptions><httpEndpoint>disabled</httpEndpoint><httpProtocolIpv6>disabled</httpProtocolIpv6><instanceMetadataTags>disabled</instanceMetadataTags></metadataOptions><networkInterfaceSet><item><deviceIndex>0</deviceIndex><subnetId>${config.subnetId}</subnetId><associatePublicIpAddress>false</associatePublicIpAddress><deleteOnTermination>true</deleteOnTermination><groupSet><groupId>${config.securityGroupId}</groupId></groupSet></item></networkInterfaceSet><blockDeviceMappingSet><item><deviceName>/dev/xvda</deviceName><ebs><encrypted>true</encrypted><deleteOnTermination>true</deleteOnTermination><volumeType>gp3</volumeType><volumeSize>32</volumeSize></ebs></item></blockDeviceMappingSet></launchTemplateData></item></launchTemplateVersionSet></DescribeLaunchTemplateVersionsResponse>`,
              { status: 200 }
            );
          }
          return new Response(
            `<DescribeAddressesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><addressesSet><item><allocationId>eipalloc-0123456789abcdef0</allocationId><publicIp>203.0.113.10</publicIp>${addressAssociation}<instanceId>i-0123456789abcdef0</instanceId></item></addressesSet></DescribeAddressesResponse>`,
            { status: 200 }
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      })
    );
    return {
      binding,
      envelope,
      roleArn,
      env,
      stackName,
      currentAmi,
      latestAmi,
      configure,
      disconnect,
    };
  }

  it('gates v1 -> v2 updates behind staged migration and omits single-step Change Set command', async () => {
    const f = sealedConnectedFixture(1);
    const service = createAwsEc2SetupService(f.env);
    const result = await service.updateInstructions(f.binding, f.envelope, f.roleArn);
    expect(awsUpdateInstructionsSchema.safeParse(result).success).toBe(true);
    expect(result.updateAvailable).toBe(true);
    expect(result.currentTemplateVersion).toBe(1);
    expect(result.latestTemplateVersion).toBe(2);
    expect(result.requiresStagedMigration).toBe(true);
    expect(result.changeSetCommand).toBeUndefined();
  });

  it('offers no Change Set for a v1 stack with a v1 target AMI change', async () => {
    const f = sealedConnectedFixture(1, { releaseTemplateVersion: 1 });
    const service = createAwsEc2SetupService(f.env);
    const result = await service.updateInstructions(f.binding, f.envelope, f.roleArn);
    expect(awsUpdateInstructionsSchema.safeParse(result).success).toBe(true);
    expect(result.currentHostAmiId).toBe(f.currentAmi);
    expect(result.latestHostAmiId).toBe(f.latestAmi);
    expect(result.updateAvailable).toBe(true);
    expect(result.requiresStagedMigration).toBe(false);
    expect(result.changeSetCommand).toBeUndefined();
  });

  it('offers no Change Set when a v2 stack targets a legacy v1 release', async () => {
    const f = sealedConnectedFixture(2, { releaseTemplateVersion: 1 });
    const service = createAwsEc2SetupService(f.env);
    const result = await service.updateInstructions(f.binding, f.envelope, f.roleArn);
    expect(awsUpdateInstructionsSchema.safeParse(result).success).toBe(true);
    expect(result.currentTemplateVersion).toBe(2);
    expect(result.latestTemplateVersion).toBe(1);
    expect(result.requiresStagedMigration).toBe(false);
    expect(result.changeSetCommand).toBeUndefined();
  });

  it('updates a stack whose account is not in the legacy release customerAccounts list', async () => {
    const f = sealedConnectedFixture(2, { releaseCustomers: ['999999999999'] });
    const result = await createAwsEc2SetupService(f.env).updateInstructions(
      f.binding,
      f.envelope,
      f.roleArn
    );
    expect(awsUpdateInstructionsSchema.safeParse(result).success).toBe(true);
    expect(result.accountId).toBe('123456789012');
  });

  it('reports a drifted pinned egress allocation with the actionable error', async () => {
    const f = sealedConnectedFixture(2, {
      liveEgressAllocationId: 'eipalloc-0aaaaaaaaaaaaaaaa',
    });
    await expect(
      createAwsEc2SetupService(f.env).updateInstructions(f.binding, f.envelope, f.roleArn)
    ).rejects.toMatchObject({ code: 'byoc_aws_egress_changed' });
  });

  it('rejects an unassociated egress address during update verification', async () => {
    const f = sealedConnectedFixture(2, { addressAssociationId: '' });
    await expect(
      createAwsEc2SetupService(f.env).updateInstructions(f.binding, f.envelope, f.roleArn)
    ).rejects.toMatchObject({ code: 'byoc_aws_stack_mismatch' });
  });

  it('emits a single-step Change Set command for a v2 mapping-based update', async () => {
    const f = sealedConnectedFixture(2);
    const service = createAwsEc2SetupService(f.env);
    const result = await service.updateInstructions(f.binding, f.envelope, f.roleArn);
    expect(awsUpdateInstructionsSchema.safeParse(result).success).toBe(true);
    expect(result.updateAvailable).toBe(true);
    expect(result.currentTemplateVersion).toBe(2);
    expect(result.latestTemplateVersion).toBe(2);
    expect(result.requiresStagedMigration).toBe(false);
    expect(result.changeSetCommand).toContain(`--stack-name ${f.stackName}`);
    expect(result.changeSetCommand).toContain(
      'ParameterKey=EgressAllocationId,UsePreviousValue=true'
    );
    // The live stack has a signed ProxyRelease and a t3.large proxy; the update keeps both.
    expect(result.proxy).toMatchObject({ connected: true });
    expect(result.changeSetCommand).toContain('ParameterKey=ProxyRelease,UsePreviousValue=true');
    expect(result.changeSetCommand).toContain(
      'ParameterKey=ProxyInstanceType,UsePreviousValue=true'
    );
  });

  it('preserves PermissionsBoundaryArn in the Change Set command only when set on the live stack', async () => {
    const bounded = sealedConnectedFixture(2, {
      permissionsBoundaryArn: 'arn:aws:iam::123456789012:policy/kilo-workload-boundary',
    });
    const boundedResult = await createAwsEc2SetupService(bounded.env).updateInstructions(
      bounded.binding,
      bounded.envelope,
      bounded.roleArn
    );
    expect(boundedResult.changeSetCommand).toContain(
      'ParameterKey=PermissionsBoundaryArn,UsePreviousValue=true'
    );

    const unbounded = sealedConnectedFixture(2, { permissionsBoundaryArn: '' });
    const unboundedResult = await createAwsEc2SetupService(unbounded.env).updateInstructions(
      unbounded.binding,
      unbounded.envelope,
      unbounded.roleArn
    );
    expect(unboundedResult.changeSetCommand).not.toContain('PermissionsBoundaryArn');
  });

  it('does not advertise an AMI update that the Change Set preserves as a customer override', async () => {
    const f = sealedConnectedFixture(2, { hostAmiParameter: 'ami-0123456789abcdef0' });
    const service = createAwsEc2SetupService(f.env);
    const result = await service.updateInstructions(f.binding, f.envelope, f.roleArn);
    expect(result.currentHostAmiId).toBe(f.currentAmi);
    expect(result.latestHostAmiId).toBe(f.latestAmi);
    // The command keeps HostAmiId at UsePreviousValue, so it cannot apply the release default.
    expect(result.updateAvailable).toBe(false);
    expect(result.changeSetCommand).toBeUndefined();
  });

  it('advertises a proxy AMI update only while the ProxyAmiId parameter uses the mapping', async () => {
    const mapping = sealedConnectedFixture(2, {
      latestImageId: 'ami-0123456789abcdef0',
      proxyAmiId: 'ami-00000000000000001',
      latestProxyImageId: 'ami-00000000000000002',
    });
    const mapped = await createAwsEc2SetupService(mapping.env).updateInstructions(
      mapping.binding,
      mapping.envelope,
      mapping.roleArn
    );
    expect(mapped.updateAvailable).toBe(true);
    expect(mapped.currentProxyAmiId).toBe('ami-00000000000000001');
    expect(mapped.latestProxyAmiId).toBe('ami-00000000000000002');
    expect(mapped.changeSetCommand).toContain('ParameterKey=ProxyAmiId,UsePreviousValue=true');

    const override = sealedConnectedFixture(2, {
      latestImageId: 'ami-0123456789abcdef0',
      proxyAmiId: 'ami-00000000000000001',
      proxyAmiParameter: 'ami-00000000000000001',
      latestProxyImageId: 'ami-00000000000000002',
    });
    const pinned = await createAwsEc2SetupService(override.env).updateInstructions(
      override.binding,
      override.envelope,
      override.roleArn
    );
    expect(pinned.updateAvailable).toBe(false);
    expect(pinned.changeSetCommand).toBeUndefined();
  });

  it('reports a status read failure instead of a confirmed proxy disconnect', async () => {
    const f = sealedConnectedFixture(2);
    const getByName = vi.fn(() => ({
      status: vi.fn(async () => {
        throw new Error('RPC unavailable');
      }),
    }));
    const service = createAwsEc2SetupService({
      ...f.env,
      AWS_STACK_PROXY: { getByName },
    } as unknown as Env);
    const result = await service.updateInstructions(f.binding, f.envelope, f.roleArn);
    expect(result.proxy).toEqual({ connected: false, unavailable: true });
  });

  it('refuses a ready connection check after the installation was disconnected', async () => {
    const f = sealedConnectedFixture(2);
    f.configure.mockResolvedValue(false);
    await expect(
      createAwsEc2SetupService(f.env).revalidate(f.binding, f.envelope, f.roleArn)
    ).rejects.toMatchObject({ code: 'byoc_aws_setup_changed' });
  });

  it('starts update egress verification when the stack resolves while the template fetch is pending', async () => {
    const f = sealedConnectedFixture(2);
    const baseFetch = globalThis.fetch;
    const templateGate = deferred<void>();
    const templateStarted = deferred<void>();
    const addressStarted = deferred<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = await requestBody(input, init);
        if (url.includes('kilo-releases.s3.us-east-1.amazonaws.com')) {
          templateStarted.resolve();
          await templateGate.promise;
        } else if (
          url.includes('ec2.us-east-1.amazonaws.com') &&
          body.includes('Action=DescribeAddresses')
        ) {
          addressStarted.resolve();
        }
        return baseFetch(input, init);
      })
    );
    const result = createAwsEc2SetupService(f.env).updateInstructions(
      f.binding,
      f.envelope,
      f.roleArn
    );
    await Promise.all([templateStarted.promise, addressStarted.promise]);
    templateGate.resolve();
    await expect(result).resolves.toMatchObject({ egressIp: '203.0.113.10' });
  });

  it('reports a template failure ahead of an in-flight egress verification failure', async () => {
    const f = sealedConnectedFixture(2);
    const baseFetch = globalThis.fetch;
    const templateGate = deferred<void>();
    const templateStarted = deferred<void>();
    const addressStarted = deferred<void>();
    const addressGate = deferred<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = await requestBody(input, init);
        if (url.includes('kilo-releases.s3.us-east-1.amazonaws.com')) {
          templateStarted.resolve();
          await templateGate.promise;
          return new Response('denied', { status: 403 });
        }
        if (
          url.includes('ec2.us-east-1.amazonaws.com') &&
          body.includes('Action=DescribeAddresses')
        ) {
          addressStarted.resolve();
          await addressGate.promise;
          return new Response('failed', {
            status: 500,
            headers: { 'x-amzn-errortype': 'RequestRejected' },
          });
        }
        return baseFetch(input, init);
      })
    );
    const result = createAwsEc2SetupService(f.env).updateInstructions(
      f.binding,
      f.envelope,
      f.roleArn
    );
    await Promise.all([templateStarted.promise, addressStarted.promise]);
    addressGate.resolve();
    // Let the address lookup finish rejecting before the template failure is released so the
    // earlier address failure is actually available to the resolver.
    await new Promise(resolve => setTimeout(resolve, 0));
    templateGate.resolve();
    await expect(result).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('starts the live address lookup while revalidation template validation is pending', async () => {
    const f = sealedConnectedFixture(2);
    const baseFetch = globalThis.fetch;
    const templateGate = deferred<void>();
    const templateStarted = deferred<void>();
    const addressStarted = deferred<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = await requestBody(input, init);
        if (
          url.includes('ec2.us-east-1.amazonaws.com') &&
          body.includes('Action=DescribeLaunchTemplateVersions')
        ) {
          templateStarted.resolve();
          await templateGate.promise;
        } else if (
          url.includes('ec2.us-east-1.amazonaws.com') &&
          body.includes('Action=DescribeAddresses')
        ) {
          addressStarted.resolve();
        }
        return baseFetch(input, init);
      })
    );
    const result = createAwsEc2SetupService(f.env).revalidate(f.binding, f.envelope, f.roleArn);
    await Promise.all([templateStarted.promise, addressStarted.promise]);
    templateGate.resolve();
    await expect(result).resolves.toEqual({ verified: true, egressIp: '203.0.113.10' });
  });

  it('keeps a resolver failure ahead of a concurrently failing address lookup', async () => {
    const f = sealedConnectedFixture(2);
    const baseFetch = globalThis.fetch;
    const templateGate = deferred<void>();
    const templateStarted = deferred<void>();
    const addressStarted = deferred<void>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = await requestBody(input, init);
        if (
          url.includes('ec2.us-east-1.amazonaws.com') &&
          body.includes('Action=DescribeLaunchTemplateVersions')
        ) {
          templateStarted.resolve();
          await templateGate.promise;
          return new Response('changed', { status: 422 });
        }
        if (
          url.includes('ec2.us-east-1.amazonaws.com') &&
          body.includes('Action=DescribeAddresses')
        ) {
          addressStarted.resolve();
          return new Response('failed', {
            status: 500,
            headers: { 'x-amzn-errortype': 'RequestRejected' },
          });
        }
        return baseFetch(input, init);
      })
    );
    const result = createAwsEc2SetupService(f.env).revalidate(f.binding, f.envelope, f.roleArn);
    await Promise.all([templateStarted.promise, addressStarted.promise]);
    // Wait until the address lookup has settled with its failure before releasing the resolver.
    await new Promise(resolve => setTimeout(resolve, 0));
    templateGate.resolve();
    await expect(result).rejects.toMatchObject({ code: 'byoc_aws_stack_mismatch' });
  });

  it('does not look up the address for an invalid live allocation', async () => {
    const f = sealedConnectedFixture(2, { liveEgressAllocationId: 'not-an-allocation' });
    const baseFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      return baseFetch(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      createAwsEc2SetupService(f.env).revalidate(f.binding, f.envelope, f.roleArn)
    ).rejects.toMatchObject({ code: 'byoc_aws_stack_mismatch' });
    const requests = await Promise.all(
      fetchMock.mock.calls.map(async ([input, init]) => requestBody(input, init))
    );
    expect(requests.some(body => body.includes('Action=DescribeAddresses'))).toBe(false);
  });

  it('omits the Change Set command and the update note when the stack is current', async () => {
    const f = sealedConnectedFixture(2, {
      latestImageId: 'ami-0123456789abcdef0',
    });
    const service = createAwsEc2SetupService(f.env);
    const result = await service.updateInstructions(f.binding, f.envelope, f.roleArn);
    expect(result.updateAvailable).toBe(false);
    expect(result.requiresStagedMigration).toBe(false);
    expect(result.changeSetCommand).toBeUndefined();
  });

  describe('putSecret concurrency and failure isolation', () => {
    function previousRef(f: ReturnType<typeof sealedConnectedFixture>) {
      return {
        installation: f.binding.generation,
        parameter: `/kilo/${f.binding.generation}/secrets/00000000-0000-4000-8000-000000000003`,
        version: 1,
      };
    }
    function envWith(
      f: ReturnType<typeof sealedConnectedFixture>,
      kmsBinding: GcpFederatedBinding,
      ids = f.binding.owner.userId
    ) {
      return { ...f.env, BYOC_AWS_IDS: ids, KMS_GCP: kmsBinding } as unknown as Env;
    }
    function sealConfig(
      f: ReturnType<typeof sealedConnectedFixture>,
      kms: ReturnType<typeof fakeKmsBinding>
    ) {
      const config = {
        region: 'us-east-1' as const,
        roleArn: f.roleArn,
        externalId: 'a'.repeat(64),
        stackId: `arn:aws:cloudformation:us-east-1:123456789012:stack/${f.stackName}/1234`,
        bucket: 'kilo-123456789012-artifacts',
        templateVersion: 2 as const,
        subnetId: 'subnet-0123456789abcdef0',
        securityGroupId: 'sg-0123456789abcdef0',
        imageId: f.currentAmi,
        launchTemplateId: 'lt-0123456789abcdef0',
        launchTemplateVersion: 1,
        installation: f.binding.generation,
        egressAllocationId: 'eipalloc-0123456789abcdef0',
        egressIp: '203.0.113.10',
      };
      return kms.seal(
        'byoc-credentials',
        JSON.stringify(config),
        awsEc2ConfigurationEnvelope(f.binding.owner, f.binding.credentialId).aad
      );
    }
    function stubAwsFetch(baseFetch: typeof fetch, onRequest?: (url: string) => void) {
      const ssmRequests: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          const body = await requestBody(input, init);
          onRequest?.(url);
          if (url.includes('ssm.us-east-1.amazonaws.com')) {
            ssmRequests.push(body);
            return Response.json({ Version: 2 });
          }
          return baseFetch(input, init);
        })
      );
      return { ssmRequests };
    }

    it('opens the secret value while preparing the writer and writes only after both succeed', async () => {
      const f = sealedConnectedFixture(2);
      const baseFetch = globalThis.fetch;
      const kms = fakeKmsBinding();
      const configEnvelope = await sealConfig(f, kms);
      const previous = previousRef(f);
      const valueAad = awsEc2PutSecretAad(f.binding.owner, previous);
      const valueEnvelope = await kms.seal('byoc-credentials', 'network-value', valueAad);
      const valueGate = deferred<void>();
      const valueStarted = deferred<void>();
      const stsStarted = deferred<void>();
      const valueAadBase64 = Buffer.from(valueAad, 'utf8').toString('base64');
      const wrappedBinding: GcpFederatedBinding = {
        async fetch(input, init) {
          const url = String(input instanceof Request ? input.url : input);
          const body =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as { additionalAuthenticatedData?: string })
              : {};
          if (url.endsWith(':decrypt') && body.additionalAuthenticatedData === valueAadBase64) {
            valueStarted.resolve();
            await valueGate.promise;
          }
          return kms.binding.fetch(input, init);
        },
      };
      const { ssmRequests } = stubAwsFetch(baseFetch, url => {
        if (url.includes('sts.us-east-1.amazonaws.com')) stsStarted.resolve();
      });
      const result = createAwsEc2SetupService(envWith(f, wrappedBinding)).putSecret(
        f.binding,
        configEnvelope,
        f.roleArn,
        previous,
        valueEnvelope
      );
      await Promise.all([valueStarted.promise, stsStarted.promise]);
      expect(ssmRequests).toHaveLength(0);
      valueGate.resolve();
      await expect(result).resolves.toEqual({ ...previous, version: 2 });
      expect(ssmRequests).toHaveLength(1);
      expect(JSON.parse(ssmRequests[0])).toMatchObject({
        Name: previous.parameter,
        Value: 'network-value',
      });
    });

    it.each([
      {
        name: 'a wrong owner',
        aad: (
          _f: ReturnType<typeof sealedConnectedFixture>,
          previous: ReturnType<typeof previousRef>
        ) => awsEc2PutSecretAad({ userId: 'owner-2' }, previous),
      },
      {
        name: 'a wrong previous reference',
        aad: (
          f: ReturnType<typeof sealedConnectedFixture>,
          _previous: ReturnType<typeof previousRef>
        ) => awsEc2PutSecretAad(f.binding.owner, { parameter: '/kilo/other/secrets/value' }),
      },
    ])('refuses $name value without writing to SSM', async ({ aad }) => {
      const f = sealedConnectedFixture(2);
      const baseFetch = globalThis.fetch;
      const kms = fakeKmsBinding();
      const configEnvelope = await sealConfig(f, kms);
      const previous = previousRef(f);
      const valueEnvelope = await kms.seal('byoc-credentials', 'network-value', aad(f, previous));
      const { ssmRequests } = stubAwsFetch(baseFetch);
      await expect(
        createAwsEc2SetupService(envWith(f, kms.binding)).putSecret(
          f.binding,
          configEnvelope,
          f.roleArn,
          previous,
          valueEnvelope
        )
      ).rejects.toMatchObject({ code: 'byoc_aws_secret_unavailable' });
      expect(ssmRequests).toHaveLength(0);
    });

    it.each([
      {
        name: 'a role mismatch',
        roleArn: 'arn:aws:iam::123456789012:role/other',
        ids: 'owner-1',
        code: 'byoc_aws_stack_mismatch',
      },
      {
        name: 'an enrollment failure',
        roleArn: undefined,
        ids: 'someone-else',
        code: 'byoc_aws_setup_unavailable',
      },
    ])('does not write to SSM when the writer fails with $name', async scenario => {
      const f = sealedConnectedFixture(2);
      const baseFetch = globalThis.fetch;
      const kms = fakeKmsBinding();
      const configEnvelope = await sealConfig(f, kms);
      const previous = previousRef(f);
      const valueEnvelope = await kms.seal(
        'byoc-credentials',
        'network-value',
        awsEc2PutSecretAad(f.binding.owner, previous)
      );
      const { ssmRequests } = stubAwsFetch(baseFetch);
      await expect(
        createAwsEc2SetupService(envWith(f, kms.binding, scenario.ids)).putSecret(
          f.binding,
          configEnvelope,
          scenario.roleArn ?? f.roleArn,
          previous,
          valueEnvelope
        )
      ).rejects.toMatchObject({ code: scenario.code });
      expect(ssmRequests).toHaveLength(0);
    });

    it('cancels pending config preparation without STS work or warnings when the value is rejected', async () => {
      const f = sealedConnectedFixture(2);
      const baseFetch = globalThis.fetch;
      const kms = fakeKmsBinding();
      const configEnvelope = await sealConfig(f, kms);
      const previous = previousRef(f);
      const valueEnvelope = await kms.seal(
        'byoc-credentials',
        'network-value',
        awsEc2PutSecretAad({ userId: 'owner-2' }, previous)
      );
      const configAadBase64 = Buffer.from(
        awsEc2ConfigurationEnvelope(f.binding.owner, f.binding.credentialId).aad,
        'utf8'
      ).toString('base64');
      const configGate = deferred<void>();
      const configStarted = deferred<void>();
      const wrappedBinding: GcpFederatedBinding = {
        async fetch(input, init) {
          const url = String(input instanceof Request ? input.url : input);
          const body =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as { additionalAuthenticatedData?: string })
              : {};
          if (url.endsWith(':decrypt') && body.additionalAuthenticatedData === configAadBase64) {
            configStarted.resolve();
            await configGate.promise;
          }
          return kms.binding.fetch(input, init);
        },
      };
      let stsRequests = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes('sts.us-east-1.amazonaws.com')) stsRequests += 1;
          return baseFetch(input, init);
        })
      );
      const warn = vi.fn();
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
      try {
        const result = createAwsEc2SetupService(envWith(f, wrappedBinding)).putSecret(
          f.binding,
          configEnvelope,
          f.roleArn,
          previous,
          valueEnvelope
        );
        await configStarted.promise;
        await expect(result).rejects.toMatchObject({ code: 'byoc_aws_secret_unavailable' });
        expect(stsRequests).toBe(0);
        configGate.resolve();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(stsRequests).toBe(0);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        withFields.mockRestore();
        configGate.resolve();
      }
    });

    it('cancels speculative STS preparation silently when the value is rejected', async () => {
      const f = sealedConnectedFixture(2);
      const baseFetch = globalThis.fetch;
      const kms = fakeKmsBinding();
      const configEnvelope = await sealConfig(f, kms);
      const previous = previousRef(f);
      const valueEnvelope = await kms.seal(
        'byoc-credentials',
        'network-value',
        awsEc2PutSecretAad(f.binding.owner, previous)
      );
      const valueAadBase64 = Buffer.from(
        awsEc2PutSecretAad(f.binding.owner, previous),
        'utf8'
      ).toString('base64');
      const valueGate = deferred<void>();
      const valueStarted = deferred<void>();
      const stsStarted = deferred<void>();
      const wrappedBinding: GcpFederatedBinding = {
        async fetch(input, init) {
          const url = String(input instanceof Request ? input.url : input);
          const body =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as { additionalAuthenticatedData?: string })
              : {};
          if (url.endsWith(':decrypt') && body.additionalAuthenticatedData === valueAadBase64) {
            valueStarted.resolve();
            await valueGate.promise;
            return new Response(JSON.stringify({ error: { code: 400, message: 'rejected' } }), {
              status: 400,
            });
          }
          return kms.binding.fetch(input, init);
        },
      };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes('sts.us-east-1.amazonaws.com')) {
            stsStarted.resolve();
            return new Promise<Response>((_, reject) => {
              const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
              if (signal?.aborted) {
                reject(signal.reason);
                return;
              }
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return baseFetch(input, init);
        })
      );
      const warn = vi.fn();
      const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
      try {
        const result = createAwsEc2SetupService(envWith(f, wrappedBinding)).putSecret(
          f.binding,
          configEnvelope,
          f.roleArn,
          previous,
          valueEnvelope
        );
        await Promise.all([valueStarted.promise, stsStarted.promise]);
        valueGate.resolve();
        await expect(result).rejects.toMatchObject({ code: 'byoc_aws_secret_unavailable' });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(warn).not.toHaveBeenCalled();
      } finally {
        withFields.mockRestore();
        valueGate.resolve();
      }
    });
  });
});

describe('draft configuration compatibility', () => {
  // The strict v1 schema the deployed web app parses a draft's configuration with.
  const legacyDraftSchema = z
    .object({
      region: z.literal('us-east-1'),
      roleArn: z.string(),
      externalId: z.string(),
      stackId: z.string(),
      bucket: z.string(),
      templateVersion: z.literal(1),
      subnetId: z.string(),
      securityGroupId: z.string(),
      imageId: z.string(),
      launchTemplateId: z.string(),
      launchTemplateVersion: z.number().int().positive(),
      installation: z.uuid(),
    })
    .strict();
  const baseConfig: AwsEc2ByocConfiguration = {
    region: 'us-east-1',
    roleArn: 'arn:aws:iam::123456789012:role/kilo-controller-x',
    externalId: 'a'.repeat(64),
    stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/kilo-x/1234',
    bucket: 'kilo-123456789012-artifacts',
    templateVersion: 1,
    subnetId: 'subnet-0123456789abcdef0',
    securityGroupId: 'sg-0123456789abcdef0',
    imageId: 'ami-0123456789abcdef0',
    launchTemplateId: 'lt-0123456789abcdef0',
    launchTemplateVersion: 1,
    installation: '00000000-0000-4000-8000-000000000001',
    egressAllocationId: 'eipalloc-0123456789abcdef0',
    egressIp: '203.0.113.10',
    kmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/00000000-0000-4000-8000-000000000001',
  };

  it('reports exactly the legacy v1 fields so the deployed web app can parse and seal them', () => {
    const draft = awsEc2DraftConfiguration(baseConfig);
    expect(legacyDraftSchema.parse(draft)).toEqual(draft);
    expect(Object.keys(draft).sort()).toEqual([
      'bucket',
      'externalId',
      'imageId',
      'installation',
      'launchTemplateId',
      'launchTemplateVersion',
      'region',
      'roleArn',
      'securityGroupId',
      'stackId',
      'subnetId',
      'templateVersion',
    ]);
  });

  it('keeps the address pins on a v2 draft for the web app that can read them', () => {
    const draft = awsEc2DraftConfiguration({ ...baseConfig, templateVersion: 2 });
    expect(draft.egressAllocationId).toBe('eipalloc-0123456789abcdef0');
    expect(draft.egressIp).toBe('203.0.113.10');
    expect(draft.kmsKeyArn).toBe(
      'arn:aws:kms:us-east-1:123456789012:key/00000000-0000-4000-8000-000000000001'
    );
  });
});

describe('legacy v1 manifest compatibility', () => {
  // The strict schemas an older Web build parses the setup intent and a connected draft with.
  const legacyIntentSchema = z
    .object({
      format: z.literal(1),
      provider: z.literal('aws-ec2'),
      accountId: z.string().regex(/^\d{12}$/),
      stackName: z.string().regex(/^kilo-[a-f0-9]{32}$/),
      externalId: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
      kiloRoleArn: z.string(),
      installation: z.uuid(),
      release: z
        .object({
          format: z.literal(1),
          templateVersion: z.literal(1),
          imageId: z.string(),
          template: z.object({ bucket: z.string(), key: z.string(), sha256: z.string() }).strict(),
          customerAccounts: z.array(z.string()).min(1),
        })
        .strict(),
    })
    .strict();
  const legacyDraftSchema = z
    .object({
      region: z.literal('us-east-1'),
      roleArn: z.string(),
      externalId: z.string(),
      stackId: z.string(),
      bucket: z.string(),
      templateVersion: z.literal(1),
      subnetId: z.string(),
      securityGroupId: z.string(),
      imageId: z.string(),
      launchTemplateId: z.string(),
      launchTemplateVersion: z.number().int().positive(),
      installation: z.uuid(),
    })
    .strict();

  it('prepares and validates a legacy v1 draft with responses an older Web build can parse', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const owner = { userId: 'legacy-v1-owner' };
    const credentialId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const accountId = '123456789012';
    const hostAmi = 'ami-0123456789abcdef0';
    const kiloRoleArn = 'arn:aws:iam::999999999999:role/kilo';
    const sha256 = 'a'.repeat(64);
    const configure = vi.fn(async () => true);
    let approvedImageReads = 0;
    const env = {
      BYOC_AWS_IDS: owner.userId,
      WORKER_URL: 'https://worker.example.com',
      AWS_BYOC_KILO_ROLE_ARN: kiloRoleArn,
      AWS_BYOC_CREDENTIALS: JSON.stringify({
        accessKeyId: 'TESTBOOTSTRAP00001',
        secretAccessKey: 'bootstrap-secret',
      }),
      AWS_EC2_BYOC_RELEASE: JSON.stringify({
        format: 1,
        templateVersion: 1,
        imageId: hostAmi,
        template: { bucket: 'kilo-releases', key: `${sha256}/template.json`, sha256 },
        customerAccounts: [accountId],
      }),
      AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
      AWS_STACK_PROXY: {
        getByName: vi.fn(() => ({
          configure,
          disconnect: vi.fn(async () => {}),
        })),
      },
    } as unknown as Env;
    Object.defineProperty(env, 'AWS_EC2_HOST_AMI_IDS', {
      enumerable: true,
      configurable: true,
      get() {
        approvedImageReads += 1;
        return hostAmi;
      },
    });

    const intent = await createAwsEc2SetupIntent(
      env,
      { owner, credentialId, generation },
      accountId
    );
    expect(legacyIntentSchema.parse(intent)).toEqual(intent);
    expect(intent.release).not.toHaveProperty('proxyImageId');

    const purpose = awsEc2SetupEnvelope({ owner, credentialId, generation });
    const envelope = parseKeyedEnvelope(
      encryptKeyedEnvelope(
        JSON.stringify(intent),
        purpose.scheme,
        { keyId: purpose.keyId, publicKeyPem: publicKey },
        purpose.aad
      ),
      purpose.scheme
    );
    const stackName = intent.stackName;
    const stackId = `arn:aws:cloudformation:us-east-1:${accountId}:stack/${stackName}/1234`;
    const roleArn = awsEc2ControllerRoleArn(intent);
    const stackXml = `<DescribeStacksResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><DescribeStacksResult><Stacks><member><StackId>${stackId}</StackId><StackName>${stackName}</StackName><StackStatus>CREATE_COMPLETE</StackStatus><Parameters><member><ParameterKey>KiloRoleArn</ParameterKey><ParameterValue>${kiloRoleArn}</ParameterValue></member><member><ParameterKey>ExternalId</ParameterKey><ParameterValue>${intent.externalId}</ParameterValue></member><member><ParameterKey>InstallationId</ParameterKey><ParameterValue>${generation}</ParameterValue></member><member><ParameterKey>KiloOrigin</ParameterKey><ParameterValue>https://worker.example.com</ParameterValue></member><member><ParameterKey>HostAmiId</ParameterKey><ParameterValue>${hostAmi}</ParameterValue></member><member><ParameterKey>EgressAllocationId</ParameterKey><ParameterValue></ParameterValue></member></Parameters><Outputs><member><OutputKey>Provider</OutputKey><OutputValue>aws-ec2</OutputValue></member><member><OutputKey>ControllerRoleArn</OutputKey><OutputValue>${roleArn}</OutputValue></member><member><OutputKey>ArtifactBucket</OutputKey><OutputValue>kilo-${accountId}-artifacts</OutputValue></member><member><OutputKey>TemplateVersion</OutputKey><OutputValue>1</OutputValue></member><member><OutputKey>PrivateSubnetId</OutputKey><OutputValue>subnet-0123456789abcdef0</OutputValue></member><member><OutputKey>HostSecurityGroupId</OutputKey><OutputValue>sg-0123456789abcdef0</OutputValue></member><member><OutputKey>HostAmiId</OutputKey><OutputValue>${hostAmi}</OutputValue></member><member><OutputKey>LaunchTemplateId</OutputKey><OutputValue>lt-0123456789abcdef0</OutputValue></member><member><OutputKey>LaunchTemplateVersion</OutputKey><OutputValue>1</OutputValue></member><member><OutputKey>InstallationId</OutputKey><OutputValue>${generation}</OutputValue></member><member><OutputKey>EgressAllocationId</OutputKey><OutputValue>eipalloc-0123456789abcdef0</OutputValue></member></Outputs></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`;
    const launchTemplateXml = `<DescribeLaunchTemplateVersionsResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><launchTemplateVersionSet><item><launchTemplateId>lt-0123456789abcdef0</launchTemplateId><versionNumber>1</versionNumber><launchTemplateData><imageId>${hostAmi}</imageId><instanceType>m7i.large</instanceType><instanceInitiatedShutdownBehavior>stop</instanceInitiatedShutdownBehavior><metadataOptions><httpEndpoint>disabled</httpEndpoint><httpProtocolIpv6>disabled</httpProtocolIpv6><instanceMetadataTags>disabled</instanceMetadataTags></metadataOptions><networkInterfaceSet><item><deviceIndex>0</deviceIndex><subnetId>subnet-0123456789abcdef0</subnetId><associatePublicIpAddress>false</associatePublicIpAddress><deleteOnTermination>true</deleteOnTermination><groupSet><groupId>sg-0123456789abcdef0</groupId></groupSet></item></networkInterfaceSet><blockDeviceMappingSet><item><deviceName>/dev/xvda</deviceName><ebs><encrypted>true</encrypted><deleteOnTermination>true</deleteOnTermination><volumeType>gp3</volumeType><volumeSize>32</volumeSize></ebs></item></blockDeviceMappingSet></launchTemplateData></item></launchTemplateVersionSet></DescribeLaunchTemplateVersionsResponse>`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('sts.us-east-1.amazonaws.com')) {
          const body =
            typeof init?.body === 'string'
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : '';
          if (
            body.includes('Action=AssumeRole') &&
            body.includes('kilo-controller-') &&
            !body.includes(`ExternalId=${intent.externalId}`)
          ) {
            return new Response(
              '<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>',
              { status: 403 }
            );
          }
          return new Response(
            `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIA0000000000000000</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
            { status: 200 }
          );
        }
        if (url.includes('cloudformation.us-east-1.amazonaws.com')) {
          return new Response(stackXml, { status: 200 });
        }
        if (url.includes('ec2.us-east-1.amazonaws.com')) {
          const body = input instanceof Request ? await input.clone().text() : '';
          if (body.includes('Action=DescribeLaunchTemplateVersions')) {
            return new Response(launchTemplateXml, { status: 200 });
          }
          return new Response(
            `<DescribeAddressesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><addressesSet><item><allocationId>eipalloc-0123456789abcdef0</allocationId><publicIp>203.0.113.10</publicIp><associationId>eipassoc-0123456789abcdef0</associationId></item></addressesSet></DescribeAddressesResponse>`,
            { status: 200 }
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      })
    );

    approvedImageReads = 0;
    const result = await createAwsEc2SetupService(env).validate(
      { owner, credentialId, generation },
      envelope
    );
    expect(result.state).toBe('connected');
    if (result.state !== 'connected') throw new Error('expected a connected draft');
    expect(approvedImageReads).toBe(1);
    expect(configure).toHaveBeenCalledTimes(1);
    expect(configure).toHaveBeenCalledWith({ region: 'us-east-1', accountId });
    expect(result.egressIp).toBe('203.0.113.10');
    expect(legacyDraftSchema.parse(result.configuration)).toEqual(result.configuration);
    expect(Object.keys(result.configuration).sort()).toEqual([
      'bucket',
      'externalId',
      'imageId',
      'installation',
      'launchTemplateId',
      'launchTemplateVersion',
      'region',
      'roleArn',
      'securityGroupId',
      'stackId',
      'subnetId',
      'templateVersion',
    ]);
  });
});
