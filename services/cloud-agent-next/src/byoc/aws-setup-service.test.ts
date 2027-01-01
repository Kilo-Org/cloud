import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assumeAwsRole,
  AwsRequestError,
  type AwsCredentials,
} from '@kilocode/worker-utils/aws-client';
import { logger } from '../logger.js';
import { assumeAwsKiloRole } from './aws-account-access.js';
import { createAwsSetupService } from './aws-setup-service.js';

type AssumeAwsRole = typeof assumeAwsRole;

vi.mock('@kilocode/worker-utils/aws-client', async importOriginal => {
  const actual = await importOriginal<{ assumeAwsRole: AssumeAwsRole }>();
  return { ...actual, assumeAwsRole: vi.fn() };
});
vi.mock('./aws-account-access.js', () => ({ assumeAwsKiloRole: vi.fn() }));

const mockedKiloRole = vi.mocked(assumeAwsKiloRole);
const mockedAssumeRole = vi.mocked(assumeAwsRole);
const credentials: AwsCredentials = {
  accessKeyId: 'FIXTURE0000000000',
  secretAccessKey: 'fixture',
  expiresAt: Date.now() + 3_600_000,
};
const roleArn = 'arn:aws:iam::123456789012:role/kilo-test';

function captureWarnings() {
  const warn = vi.fn();
  const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
  return { warn, withFields };
}

beforeEach(async () => {
  const actual = await vi.importActual<{ assumeAwsRole: AssumeAwsRole }>(
    '@kilocode/worker-utils/aws-client'
  );
  mockedAssumeRole.mockImplementation(options => actual.assumeAwsRole(options));
});

afterEach(() => {
  vi.restoreAllMocks();
  mockedKiloRole.mockReset();
  mockedAssumeRole.mockReset();
});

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
    const { withFields, warn } = captureWarnings();
    const { requests, result } = await published(() => new Response('denied', { status: 403 }));
    await expect(result).rejects.toMatchObject({
      code: 'byoc_aws_setup_unavailable',
      cause: expect.objectContaining({
        name: 'AwsRequestError',
        status: 403,
        code: 'TemplateUnavailable',
      }),
    });
    expect(requests).toHaveLength(1);
    expect(withFields).toHaveBeenCalledWith({
      provider: 'aws',
      stage: 'template',
      code: 'byoc_aws_setup_unavailable',
      errorName: 'AwsRequestError',
      status: 403,
    });
    expect(warn).toHaveBeenCalledWith('AWS setup failed');
    expect(JSON.stringify(withFields.mock.calls)).not.toContain('denied');
  });

  it('fails setup when the public template does not match the release', async () => {
    const { withFields } = captureWarnings();
    const { result } = await published(() => new Response(body), 'f'.repeat(64));
    await expect(result).rejects.toMatchObject({
      code: 'byoc_aws_setup_unavailable',
      cause: expect.objectContaining({ message: 'Template checksum mismatch' }),
    });
    expect(withFields).toHaveBeenCalledWith({
      provider: 'aws',
      stage: 'template',
      code: 'byoc_aws_setup_unavailable',
      errorName: 'Error',
    });
  });
});

describe('setup failure attribution', () => {
  it('preserves the Kilo role lookup error and logs its bounded stage', async () => {
    const { withFields } = captureWarnings();
    const failure = new AwsRequestError(403, 'AccessDenied');
    mockedKiloRole.mockRejectedValueOnce(failure);
    const service = createAwsSetupService({});
    await expect(
      service.customer(roleArn, 'external-id', AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({ code: 'byoc_aws_setup_unavailable', cause: failure });
    expect(withFields).toHaveBeenCalledWith({
      provider: 'aws',
      stage: 'kilo_role',
      code: 'byoc_aws_setup_unavailable',
      errorName: 'AwsRequestError',
      status: 403,
    });
  });

  it('starts the customer role assumption and both external-ID probes concurrently', async () => {
    mockedKiloRole.mockResolvedValueOnce(credentials);
    const deferred = new Map<string, (outcome: Promise<AwsCredentials>) => void>();
    let markStarted!: () => void;
    const allStarted = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    mockedAssumeRole.mockImplementation(async options => {
      const pending = new Promise<AwsCredentials>((resolve, reject) => {
        deferred.set(String(options.externalId), outcome => {
          outcome.then(resolve, reject);
        });
      });
      if (deferred.size === 3) markStarted();
      return pending;
    });
    const service = createAwsSetupService({});
    const result = service.customer(roleArn, 'external-id', AbortSignal.timeout(5_000));
    await allStarted;
    expect(mockedAssumeRole).toHaveBeenCalledTimes(3);
    expect(deferred.has('external-id')).toBe(true);
    expect(deferred.has('undefined')).toBe(true);
    const wrongIds = [...deferred.keys()].filter(id => id !== 'external-id' && id !== 'undefined');
    expect(wrongIds).toHaveLength(1);
    expect(wrongIds[0]).toMatch(/^[0-9a-f]{11}$/);
    deferred.get('external-id')!(Promise.resolve(credentials));
    for (const [id, settle] of deferred) {
      if (id !== 'external-id') settle(Promise.reject(new AwsRequestError(403, 'AccessDenied')));
    }
    await expect(result).resolves.toBe(credentials);
    expect(mockedAssumeRole).toHaveBeenCalledTimes(3);
  });

  it('keeps the primary customer-role failure ahead of the speculative probes', async () => {
    const { withFields } = captureWarnings();
    mockedKiloRole.mockResolvedValueOnce(credentials);
    let abortedProbes = 0;
    mockedAssumeRole.mockImplementation(options => {
      if (options.externalId === 'external-id')
        return Promise.reject(new AwsRequestError(403, 'AccessDenied'));
      return new Promise<AwsCredentials>((_, reject) => {
        options.signal?.addEventListener(
          'abort',
          () => {
            abortedProbes += 1;
            reject(new AwsRequestError(500, 'InternalError'));
          },
          { once: true }
        );
      });
    });
    const service = createAwsSetupService({});
    await expect(
      service.customer(roleArn, 'external-id', AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({ code: 'byoc_aws_role_unavailable' });
    expect(mockedAssumeRole).toHaveBeenCalledTimes(3);
    expect(abortedProbes).toBe(2);
    expect(withFields).toHaveBeenCalledWith({
      provider: 'aws',
      stage: 'customer_role',
      code: 'byoc_aws_role_unavailable',
      errorName: 'AwsRequestError',
      status: 403,
    });
  });

  it('retries only the transient primary role request without repeating successful probes', async () => {
    mockedKiloRole.mockResolvedValueOnce(credentials);
    let primaryAttempts = 0;
    mockedAssumeRole.mockImplementation(async options => {
      if (options.externalId === 'external-id') {
        primaryAttempts += 1;
        if (primaryAttempts === 1) throw new AwsRequestError(500, 'InternalError');
        return credentials;
      }
      throw new AwsRequestError(403, 'AccessDenied');
    });
    const service = createAwsSetupService({});
    await expect(
      service.customer(roleArn, 'external-id', AbortSignal.timeout(5_000))
    ).resolves.toBe(credentials);
    expect(primaryAttempts).toBe(2);
    expect(mockedAssumeRole).toHaveBeenCalledTimes(4);
  });

  it('preserves the customer role assumption error and logs its bounded stage', async () => {
    const { withFields } = captureWarnings();
    mockedKiloRole.mockResolvedValueOnce(credentials);
    const service = createAwsSetupService(
      {},
      {
        fetch: async () =>
          new Response('upstream-body', {
            status: 403,
            headers: { 'x-amzn-errortype': 'AccessDenied' },
          }),
      }
    );
    await expect(
      service.customer(roleArn, 'external-id', AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({
      code: 'byoc_aws_role_unavailable',
      cause: expect.objectContaining({
        name: 'AwsRequestError',
        status: 403,
        code: 'AccessDenied',
      }),
    });
    expect(withFields).toHaveBeenCalledWith({
      provider: 'aws',
      stage: 'customer_role',
      code: 'byoc_aws_role_unavailable',
      errorName: 'AwsRequestError',
      status: 403,
    });
    expect(JSON.stringify(withFields.mock.calls)).not.toContain('upstream-body');
  });

  it.each([
    {
      name: 'the external ID is not enforced',
      wrongOutcome: 'granted' as const,
      code: 'byoc_aws_external_id_not_enforced',
      cause: undefined,
      fields: {
        provider: 'aws',
        stage: 'external_id_probe',
        code: 'byoc_aws_external_id_not_enforced',
      },
    },
    {
      name: 'one probe fails transiently after another is rejected with 403',
      wrongOutcome: 'transient' as const,
      code: 'byoc_aws_setup_unavailable',
      cause: expect.objectContaining({ status: 500, code: 'InternalError' }),
      fields: {
        provider: 'aws',
        stage: 'external_id_probe',
        code: 'byoc_aws_setup_unavailable',
        errorName: 'AwsRequestError',
        status: 500,
      },
    },
    {
      name: 'one probe fails with a non-403 rejection after another is rejected with 403',
      wrongOutcome: 'invalid' as const,
      code: 'byoc_aws_role_unavailable',
      cause: expect.objectContaining({ status: 400, code: 'ValidationError' }),
      fields: {
        provider: 'aws',
        stage: 'external_id_probe',
        code: 'byoc_aws_role_unavailable',
        errorName: 'AwsRequestError',
        status: 400,
      },
    },
  ])('attributes external-ID probe failure when $name', async scenario => {
    const { withFields } = captureWarnings();
    mockedKiloRole.mockResolvedValueOnce(credentials);
    mockedAssumeRole.mockImplementation(async options => {
      if (options.externalId === 'external-id') return credentials;
      if (options.externalId === undefined) throw new AwsRequestError(403, 'AccessDenied');
      if (scenario.wrongOutcome === 'granted') return credentials;
      if (scenario.wrongOutcome === 'transient') throw new AwsRequestError(500, 'InternalError');
      throw new AwsRequestError(400, 'ValidationError');
    });
    const service = createAwsSetupService({});
    await expect(
      service.customer(roleArn, 'external-id', AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({
      code: scenario.code,
      ...(scenario.cause === undefined ? {} : { cause: scenario.cause }),
    });
    expect(withFields).toHaveBeenCalledWith(scenario.fields);
    expect(JSON.stringify(withFields.mock.calls)).not.toContain('upstream-body');
  });

  it('attributes an aborted external-ID probe to the abort reason rather than a rejected 403 probe', async () => {
    const { withFields } = captureWarnings();
    mockedKiloRole.mockResolvedValueOnce(credentials);
    const controller = new AbortController();
    const abortReason = new Error('probe timed out');
    mockedAssumeRole.mockImplementation(async (options): Promise<AwsCredentials> => {
      if (options.externalId === 'external-id') return credentials;
      if (options.externalId === undefined) throw new AwsRequestError(403, 'AccessDenied');
      setTimeout(() => controller.abort(abortReason), 0);
      await new Promise<never>((_, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
          once: true,
        });
      });
      throw new Error('unreachable');
    });
    const service = createAwsSetupService({});
    await expect(service.customer(roleArn, 'external-id', controller.signal)).rejects.toMatchObject(
      {
        code: 'byoc_aws_setup_unavailable',
        cause: abortReason,
      }
    );
    expect(withFields).toHaveBeenCalledWith({
      provider: 'aws',
      stage: 'external_id_probe',
      code: 'byoc_aws_setup_unavailable',
      errorName: 'Error',
    });
  });

  it('preserves the stack read error and logs its bounded stage', async () => {
    const { withFields } = captureWarnings();
    const service = createAwsSetupService(
      {},
      {
        fetch: async () =>
          new Response('upstream-body', {
            status: 403,
            headers: { 'x-amzn-errortype': 'AccessDenied' },
          }),
      }
    );
    await expect(
      service.stack(credentials, 'kilo-stack-1', AbortSignal.timeout(5_000))
    ).rejects.toMatchObject({
      code: 'byoc_aws_stack_unavailable',
      cause: expect.objectContaining({
        name: 'AwsRequestError',
        status: 403,
        code: 'AccessDenied',
      }),
    });
    expect(withFields).toHaveBeenCalledWith({
      provider: 'aws',
      stage: 'stack',
      code: 'byoc_aws_stack_unavailable',
      errorName: 'AwsRequestError',
      status: 403,
    });
    expect(JSON.stringify(withFields.mock.calls)).not.toContain('upstream-body');
  });
});
