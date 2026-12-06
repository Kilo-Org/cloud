import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { z } from 'zod';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import type * as StsTokens from '@kilocode/web-shared/lib/sts-service-tokens';
import type * as LegacyCredential from '@kilocode/web-shared/lib/internal-api-secret';
import type { AwsSetupRequest } from '@kilocode/worker-utils/aws-onboarding-api';
import type * as Client from './aws-setup-client';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
  stsCallerToken: jest.fn(),
  stsTokenFailure: () => ({ errorName: 'FixtureMintFailure' }),
}));
jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: jest.fn(),
}));

const base = 'https://cloud-agent-next.kilosessions.ai';
const actionHeader = 'x-kilo-service-authorization';
const scope = { audience: 'cloud-agent-next', scope: 'cloud-agent-next:byoc.aws-setup' };
const input = {
  action: 'enrollment',
  provider: 'aws-ec2',
  owner: { organizationId: '8f1f1c58-6c3f-4a1a-9e64-0d5f1f3c2b11' },
} satisfies AwsSetupRequest;
const responseSchema = z.object({ enrolled: z.boolean(), available: z.boolean() }).strict();
const enrolled = { enrolled: true, available: true };

function harness(overrides: Record<string, string | undefined> = {}) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    CLOUD_AGENT_NEXT_API_URL: base,
    ...overrides,
  });
  jest.resetModules();
  const mint = jest.mocked(
    jest.requireMock<typeof StsTokens>('@kilocode/web-shared/lib/sts-service-tokens')
      .stsCallerToken
  );
  mint.mockImplementation(async (_environment, request: ServiceTokenRequest) => request.scope);
  const legacyRead = jest.mocked(
    jest.requireMock<typeof LegacyCredential>('@kilocode/web-shared/lib/internal-api-secret')
      .readInternalApiSecret
  );
  legacyRead.mockResolvedValue('legacy-fixture');
  const fetch = jest.spyOn(globalThis, 'fetch');
  const { awsSetupRequest } = jest.requireActual<typeof Client>('./aws-setup-client');
  return { mint, legacyRead, fetch, awsSetupRequest };
}

afterEach(() => {
  jest.restoreAllMocks();
});

function wireRequest(fetch: jest.SpiedFunction<typeof globalThis.fetch>) {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  return new Request(url, init);
}

describe('AWS setup sender', () => {
  it.each([undefined, 'legacy', 'typo'])(
    'mints the one scoped token from confirmed production under switches %j',
    async switchValue => {
      const { mint, legacyRead, fetch, awsSetupRequest } = harness({
        CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: switchValue,
        CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: switchValue,
      });
      fetch.mockResolvedValue(Response.json(enrolled));
      await expect(awsSetupRequest(input, responseSchema)).resolves.toEqual(enrolled);
      const request = wireRequest(fetch);
      expect(`${new URL(request.url).origin}${new URL(request.url).pathname}`).toBe(
        `${base}/internal/byoc/aws/setup`
      );
      expect(request.method).toBe('POST');
      expect(request.redirect).toBe('manual');
      expect(request.headers.get(actionHeader)).toBe('Bearer cloud-agent-next:byoc.aws-setup');
      expect(request.headers.get('x-internal-api-key')).toBeNull();
      await expect(request.json()).resolves.toEqual(input);
      expect(mint.mock.calls).toEqual([['production', scope]]);
      expect(legacyRead).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a preview', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
    ['local development', { VERCEL_ENV: undefined, VERCEL_TARGET_ENV: undefined }],
  ])('keeps the shared key outside confirmed production in %s', async (_label, overrides) => {
    const { mint, legacyRead, fetch, awsSetupRequest } = harness(overrides);
    fetch.mockResolvedValue(Response.json(enrolled));
    await expect(awsSetupRequest(input, responseSchema)).resolves.toEqual(enrolled);
    const request = wireRequest(fetch);
    expect(request.headers.get(actionHeader)).toBeNull();
    expect(request.headers.get('x-internal-api-key')).toBe('legacy-fixture');
    expect(mint).not.toHaveBeenCalled();
    expect(legacyRead).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-canonical destination in confirmed production before either credential', async () => {
    const { mint, legacyRead, fetch, awsSetupRequest } = harness({
      CLOUD_AGENT_NEXT_API_URL: 'https://cloud-agent-next.example.test',
    });
    await expect(awsSetupRequest(input, responseSchema)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(mint).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
