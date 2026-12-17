import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import type { HonoContext } from '../hono-context.js';
import type { Env } from '../types.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
  type TestSigner,
} from '../internal-service-auth.test-fixture.js';
import { INTERNAL_API_KEY_HEADER } from '../internal-service-auth.js';
import { registerAwsSetupRoutes } from './aws-setup-routes.js';

const hash = 'a'.repeat(64);
const binding = {
  owner: { userId: 'oauth/provider/user' },
  credentialId: crypto.randomUUID(),
  generation: crypto.randomUUID(),
};
const setupRequest = { provider: 'aws-ec2', ...binding };
const internalKey = 'test-internal-api-key';
const env = {
  INTERNAL_API_SECRET: internalKey,
  BYOC_AWS_IDS: binding.owner.userId,
  WORKER_URL: 'https://worker.example.com',
  AWS_BYOC_KILO_ROLE_ARN: 'arn:aws:iam::123456789012:role/kilo',
  AWS_EC2_HOST_AMI_IDS: 'ami-0123456789abcdef0',
  AWS_EC2_BYOC_RELEASE: JSON.stringify({
    format: 1,
    templateVersion: 1,
    imageId: 'ami-0123456789abcdef0',
    template: { bucket: 'kilo-releases', key: `${hash}/template.json`, sha256: hash },
    customerAccounts: ['999999999999'],
  }),
} as Env;
function appRequest(body: unknown, headers: Record<string, string>, requestEnv: Env) {
  const app = new Hono<HonoContext>();
  registerAwsSetupRoutes(app);
  return app.request(
    '/internal/byoc/aws/setup',
    {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
    requestEnv
  );
}
function request(body: unknown, authorized = true, requestEnv: Env = env) {
  return appRequest(body, authorized ? { 'x-internal-api-key': internalKey } : {}, requestEnv);
}
describe('internal AWS setup authority boundary', () => {
  it('requires internal authorization before parsing or generating setup', async () => {
    expect(
      (await request({ action: 'prepare', ...setupRequest, accountId: '999999999999' }, false))
        .status
    ).toBe(401);
  });
  it('refuses mixed credentials outside production and still admits the shared key alone', async () => {
    const prepare = { action: 'prepare', ...setupRequest, accountId: '999999999999' };
    const mixed = await appRequest(
      prepare,
      {
        [INTERNAL_API_KEY_HEADER]: internalKey,
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: 'Bearer unverified',
      },
      env
    );
    expect(mixed.status).toBe(400);
    expect(await mixed.json()).toEqual({ error: 'invalid_request' });
    expect((await request(prepare)).status).toBe(200);
  });
  it('passes only binding fields to strict setup contracts', async () => {
    const response = await request({
      action: 'prepare',
      ...setupRequest,
      accountId: '999999999999',
    });
    expect(response.status).toBe(200);
    const value = (await response.json()) as { stackName: string; externalId: string };
    expect(value.stackName).toBe(`kilo-${binding.credentialId.replaceAll('-', '')}`);
    expect(value.externalId).toMatch(/^[a-f0-9]{64}$/);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
  it('prepares an enrolled organization whose account is not in the legacy customerAccounts list', async () => {
    const response = await request(
      {
        action: 'prepare',
        provider: 'aws-ec2',
        owner: { organizationId: crypto.randomUUID() },
        credentialId: crypto.randomUUID(),
        generation: crypto.randomUUID(),
        accountId: '123456789012',
      },
      true,
      { ...env, BYOC_AWS_IDS: 'org:*' }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      accountId: '123456789012',
      release: { customerAccounts: ['123456789012'] },
    });
  });
  it.each([
    '{',
    'x'.repeat(65 * 1024),
    {
      action: 'enrollment',
      owner: { userId: 'x', organizationId: crypto.randomUUID() },
    },
    { action: 'enrollment', provider: 'aws-ec2', owner: binding.owner, credentials: 'untrusted' },
    { action: 'enrollment', owner: binding.owner },
    { action: 'enrollment', provider: 'aws-ecs', owner: binding.owner },
    { action: 'prepare', ...binding, provider: 'aws', accountId: '999999999999' },
  ])('rejects malformed, oversized, retired or extra authority fields', async value => {
    expect((await request(value)).status).toBe(400);
  });
  it('returns fixed errors for unenrolled owners and malformed envelopes', async () => {
    const denied = await request({
      action: 'prepare',
      ...setupRequest,
      owner: { userId: 'other' },
      accountId: '999999999999',
    });
    expect(await denied.json()).toEqual({ error: 'byoc_aws_setup_unavailable' });
    const badEnvelope = await request({
      action: 'instructions',
      ...setupRequest,
      envelope: { providerSecret: 'must-not-return' },
    });
    expect(await badEnvelope.json()).toEqual({ error: 'byoc_aws_setup_changed' });
  });
});

describe('internal AWS setup STS admission', () => {
  let signer: TestSigner;
  const STS_ENV = {
    ...env,
    ENVIRONMENT: 'production',
    STS_ENVIRONMENT: 'production',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    STS: {
      getBundle: async () => ({
        status: 'ok' as const,
        workload: 'cloud-agent-next',
        environment: 'production' as const,
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-04T00:00:00.000Z',
        secrets: {
          INTERNAL_API_SECRET: { value: internalKey, version: 1 },
          AWS_BYOC_CREDENTIALS: {
            value: JSON.stringify({
              accessKeyId: 'AKIABOOT0000000000',
              secretAccessKey: 'bootstrap',
            }),
            version: 1,
          },
          AWS_BYOC_KILO_ROLE_ARN: { value: env.AWS_BYOC_KILO_ROLE_ARN, version: 1 },
          AWS_EC2_BYOC_RELEASE: { value: env.AWS_EC2_BYOC_RELEASE, version: 1 },
          AWS_EC2_HOST_AMI_IDS: { value: env.AWS_EC2_HOST_AMI_IDS, version: 1 },
        },
        missing: [],
      }),
      mintTokens: async () => ({ status: 'unavailable' as const, retryAfterSeconds: 1 }),
    },
  } as Env;
  const prepare = { action: 'prepare', ...setupRequest, accountId: '999999999999' };
  const headers = async (overrides: Parameters<typeof serviceToken>[1] = {}) => ({
    [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: await serviceToken(signer, {
      scope: 'cloud-agent-next:byoc.aws-setup',
      ...overrides,
    }),
  });

  beforeAll(async () => {
    signer = await testSigner();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('admits a web token of the AWS setup scope without reading the shared secret', async () => {
    stubKeySet(signer);
    const response = await appRequest(prepare, await headers(), {
      ...STS_ENV,
      INTERNAL_API_SECRET: undefined,
    });
    expect(response.status).toBe(200);
  });

  it('refuses the retired shared secret in production', async () => {
    const response = await request(prepare, true, STS_ENV);
    expect(response.status).toBe(401);
  });

  it('never falls back to the shared secret after an STS refusal', async () => {
    stubKeySet(signer);
    for (const overrides of [
      { scope: 'cloud-agent-next:streams.close' },
      { workload: 'kilo-code-review-worker' },
      { aud: 'o11y', scope: 'o11y:alerting.read' },
    ]) {
      const response = await appRequest(prepare, await headers(overrides), STS_ENV);
      expect(response.status).toBe(403);
    }
    const expired = await appRequest(prepare, await headers({ expired: true }), STS_ENV);
    expect(expired.status).toBe(401);
  });

  it('refuses both credentials together', async () => {
    stubKeySet(signer);
    const response = await appRequest(
      prepare,
      { ...(await headers()), [INTERNAL_API_KEY_HEADER]: internalKey },
      STS_ENV
    );
    expect(response.status).toBe(400);
  });
});
