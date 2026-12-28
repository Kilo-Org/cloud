import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudAgentNextSecretsEnv } from '../secrets.js';
import { AWS_SETUP_FAILED_LOG_TAG, createAwsSetupService } from './aws-setup-service.js';

const body = '{"AWSTemplateFormatVersion":"2010-09-09"}';
async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function published(response: () => Response, sha?: string) {
  const requests: Request[] = [];
  const service = createAwsSetupService(
    {},
    {
      fetch: async request => {
        requests.push(request);
        return response();
      },
    }
  );
  const template = {
    bucket: 'kilo-release-example',
    key: 'templates/abc/template.ec2.json',
    sha256: sha ?? (await sha256(body)),
  };
  return { requests, result: service.publishedTemplate(template, AbortSignal.timeout(5_000)) };
}

const kiloRoleArn = 'arn:aws:iam::999999999999:role/kilo';
const customerRoleArn = 'arn:aws:iam::123456789012:role/kilo-controller-x';
const externalId = 'external-id-12345';
const env = {
  AWS_BYOC_CREDENTIALS: JSON.stringify({
    accessKeyId: 'AKIABOOT0000000000',
    secretAccessKey: 'bootstrap-secret',
  }),
  AWS_BYOC_KILO_ROLE_ARN: kiloRoleArn,
} as CloudAgentNextSecretsEnv;
const customerCredentials = {
  accessKeyId: 'ASIACUSTOMER000000',
  secretAccessKey: 'syntheticsecret',
  sessionToken: 'SyntheticToken',
};

function stsCredentials(accessKeyId: string) {
  return new Response(
    `<AssumeRoleResponse><Credentials><AccessKeyId>${accessKeyId}</AccessKeyId><SecretAccessKey>syntheticsecret</SecretAccessKey><SessionToken>SyntheticToken</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResponse>`
  );
}

function setupFetch(options: { grant?: () => Response; probe?: () => Response }) {
  return async (request: Request) => {
    const params = new URLSearchParams(await request.text());
    if (params.get('RoleArn') === kiloRoleArn) return stsCredentials('ASIAKILO0000000000');
    if (params.get('ExternalId') === externalId)
      return options.grant?.() ?? stsCredentials(customerCredentials.accessKeyId);
    return (
      options.probe?.() ??
      new Response('denied', {
        status: 403,
        headers: { 'x-amzn-errortype': 'AccessDenied' },
      })
    );
  };
}

function captureFailures(): () => Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const capture = (...args: unknown[]) => {
    const first = args[0];
    if (first && typeof first === 'object') {
      records.push(first as Record<string, unknown>);
      return;
    }
    if (typeof first !== 'string') return;
    try {
      const parsed = JSON.parse(first);
      if (parsed && typeof parsed === 'object') records.push(parsed as Record<string, unknown>);
    } catch {
      // Ignore non-JSON console output from unrelated code.
    }
  };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  return () => records.filter(record => record.logTag === AWS_SETUP_FAILED_LOG_TAG);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('publishedTemplate', () => {
  it('reads the public template without credentials and returns a permanent link', async () => {
    const { requests, result } = await published(() => new Response(body));
    await expect(result).resolves.toBe(
      'https://kilo-release-example.s3.us-east-1.amazonaws.com/templates/abc/template.ec2.json'
    );
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.has('authorization')).toBe(false);
  });

  it('fails setup when the template is private', async () => {
    const { requests, result } = await published(() => new Response('denied', { status: 403 }));
    await expect(result).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
    expect(requests).toHaveLength(1);
  });

  it('fails setup when the public template does not match the release', async () => {
    const { result } = await published(() => new Response(body), 'f'.repeat(64));
    await expect(result).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
  });

  it('attributes a public template fetch failure without logging the URL or key', async () => {
    const failures = captureFailures();
    const { result } = await published(() => new Response('denied', { status: 403 }));
    await expect(result).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
    const records = failures();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stage: 'published_template',
      code: 'byoc_aws_setup_unavailable',
      errorName: 'AwsRequestError',
      httpStatus: 403,
      awsCode: 'TemplateUnavailable',
    });
    const serialized = JSON.stringify(records[0]);
    expect(serialized).not.toContain('kilo-release-example');
    expect(serialized).not.toContain('template.ec2.json');
    expect(serialized).not.toContain('denied');
  });

  it('does not copy an unclassified upstream message into the failure log', async () => {
    const failures = captureFailures();
    const rawMessage =
      'failed reading https://kilo-release-example.s3.us-east-1.amazonaws.com/templates/abc/template.ec2.json';
    const service = createAwsSetupService(
      {},
      {
        fetch: async () => {
          throw new Error(rawMessage);
        },
      }
    );
    await expect(
      service.publishedTemplate(
        {
          bucket: 'kilo-release-example',
          key: 'templates/abc/template.ec2.json',
          sha256: 'f'.repeat(64),
        },
        AbortSignal.timeout(5_000)
      )
    ).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
    const records = failures();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stage: 'published_template',
      code: 'byoc_aws_setup_unavailable',
      errorName: 'Error',
    });
    expect(records[0]).not.toHaveProperty('httpStatus');
    expect(records[0]).not.toHaveProperty('awsCode');
    expect(JSON.stringify(records[0])).not.toContain(rawMessage);
  });
});

describe('setup failure attribution', () => {
  it('attributes a Kilo role assumption failure with its bounded AWS status', async () => {
    const failures = captureFailures();
    const service = createAwsSetupService(env, {
      fetch: async () =>
        new Response('raw upstream body containing secrets', {
          status: 403,
          headers: { 'x-amzn-errortype': 'AccessDenied:detail' },
        }),
    });
    await expect(
      service.customer(customerRoleArn, externalId, AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable' });
    const records = failures();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stage: 'kilo_role',
      code: 'byoc_aws_setup_unavailable',
      errorName: 'AwsRequestError',
      httpStatus: 403,
      awsCode: 'AccessDenied',
    });
    const serialized = JSON.stringify(records[0]);
    expect(serialized).not.toContain('raw upstream body containing secrets');
    expect(serialized).not.toContain('AccessDenied:detail');
    expect(serialized).not.toContain(kiloRoleArn);
  });

  it('attributes a customer role assumption failure', async () => {
    const failures = captureFailures();
    const service = createAwsSetupService(env, {
      fetch: setupFetch({
        grant: () =>
          new Response('denied', {
            status: 403,
            headers: { 'x-amzn-errortype': 'AccessDenied' },
          }),
      }),
    });
    await expect(
      service.customer(customerRoleArn, externalId, AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({ code: 'byoc_aws_role_unavailable' });
    const records = failures();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stage: 'customer_role',
      code: 'byoc_aws_role_unavailable',
      errorName: 'AwsRequestError',
      httpStatus: 403,
      awsCode: 'AccessDenied',
    });
    expect(JSON.stringify(records[0])).not.toContain(externalId);
  });

  it('returns customer credentials without a failure log when both probes are expected 403 denials', async () => {
    const failures = captureFailures();
    const fetch = vi.fn(setupFetch({}));
    const service = createAwsSetupService(env, { fetch });
    await expect(
      service.customer(customerRoleArn, externalId, AbortSignal.timeout(5_000))
    ).resolves.toMatchObject(customerCredentials);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(failures()).toHaveLength(0);
  });

  it('attributes an unexpected customer role probe failure', async () => {
    const failures = captureFailures();
    const service = createAwsSetupService(env, {
      fetch: setupFetch({
        probe: () =>
          new Response('bad probe', {
            status: 400,
            headers: { 'x-amzn-errortype': 'ValidationError' },
          }),
      }),
    });
    await expect(
      service.customer(customerRoleArn, externalId, AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({ code: 'byoc_aws_role_unavailable' });
    const records = failures();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stage: 'customer_role_probe',
      code: 'byoc_aws_role_unavailable',
      errorName: 'AwsRequestError',
      httpStatus: 400,
      awsCode: 'ValidationError',
    });
    expect(JSON.stringify(records[0])).not.toContain('bad probe');
  });

  it('attributes a CloudFormation stack read failure', async () => {
    const failures = captureFailures();
    const service = createAwsSetupService(
      {},
      {
        fetch: async () =>
          new Response('denied', {
            status: 403,
            headers: { 'x-amzn-errortype': 'AccessDenied' },
          }),
      }
    );
    await expect(
      service.stack(customerCredentials, 'kilo-stack', AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({ code: 'byoc_aws_stack_unavailable' });
    const records = failures();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      stage: 'stack',
      code: 'byoc_aws_stack_unavailable',
      errorName: 'AwsRequestError',
      httpStatus: 403,
      awsCode: 'AccessDenied',
    });
    expect(JSON.stringify(records[0])).not.toContain('kilo-stack');
  });
});
