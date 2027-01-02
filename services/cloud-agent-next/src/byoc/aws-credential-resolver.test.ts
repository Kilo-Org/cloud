import { generateKeyPairSync } from 'node:crypto';
import type { MintRequest } from '@kilocode/sts-contracts';
import { encryptKeyedEnvelope, parseKeyedEnvelope } from '@kilocode/encryption';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { AWS_BYOC_ENVELOPE_KEY_ID } from '@kilocode/worker-utils/aws-byoc';
import { AWS_EC2_BYOC_ENVELOPE_SCHEME } from '@kilocode/worker-utils/aws-ec2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';
import {
  decryptAwsEc2ByocConfiguration,
  fetchAwsByocConnection,
  resolveAwsEc2ByocConfiguration,
} from './aws-credential-resolver.js';
import { byocOwnerKey, type ByocSource } from './owner.js';
import { fakeKmsBinding } from '../../test/helpers/fake-kms.js';
import { STS_WEB_BYOC_CREDENTIALS_READ } from '@kilocode/sts-contracts';

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const source = { userId: 'oauth/user-one', credentialId: '22222222-2222-4222-8222-222222222222' };
const organization = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  credentialId: source.credentialId,
};
const env = {
  KILOCODE_BACKEND_BASE_URL: 'https://backend.example.test/',
  AGENT_ENV_VARS_PRIVATE_KEY: keys.privateKey,
  INTERNAL_API_SECRET_PROD: { get: async () => 'internal-secret' },
} as Env;

function envelope(
  owner: ByocSource = source,
  config: unknown = EC2_TEST_CONFIG,
  scheme = AWS_EC2_BYOC_ENVELOPE_SCHEME,
  purpose = 'byoc-aws-ec2-configuration'
) {
  return parseKeyedEnvelope(
    encryptKeyedEnvelope(
      JSON.stringify(config),
      scheme,
      { keyId: AWS_BYOC_ENVELOPE_KEY_ID, publicKeyPem: keys.publicKey },
      `${purpose}:v1:${byocOwnerKey(owner)}:${owner.credentialId}`
    ),
    scheme
  );
}
function connection(overrides: Record<string, unknown> = {}, owner: ByocSource = source) {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({
      ...owner,
      setupStatus: 'ready',
      credentialsEncrypted: envelope(owner),
      ...overrides,
    })
  );
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());

describe('AWS BYOC connection authority', () => {
  it.each([source, organization])('decrypts only the selected owner: %j', async owner => {
    const fetcher = connection({}, owner);
    await expect(resolveAwsEc2ByocConfiguration(env, owner)).resolves.toEqual(EC2_TEST_CONFIG);
    const [url, init] = fetcher.mock.calls[0];
    if (typeof url !== 'string') throw new Error('Expected a URL string');
    const query = new URL(url).searchParams;
    expect(query.get('provider')).toBe('aws-ec2');
    expect(query.get('credentialId')).toBe(owner.credentialId);
    expect(query.get('userId')).toBe('userId' in owner ? owner.userId : null);
    expect(query.get('organizationId')).toBe(
      'organizationId' in owner ? owner.organizationId : null
    );
    expect(init?.redirect).toBe('manual');
  });
  it.each([
    { userId: 'oauth/other' },
    { credentialId: '33333333-3333-4333-8333-333333333333' },
    { organizationId: organization.organizationId },
  ])('rejects a response from another authority: %j', async override => {
    connection(override);
    await expect(fetchAwsByocConnection(env, source, source.credentialId)).rejects.toThrow(
      'byoc_aws_not_ready'
    );
  });
  it.each([
    { ...source, userId: 'oauth/other' },
    { ...source, credentialId: '33333333-3333-4333-8333-333333333333' },
  ])('rejects ciphertext copied from another owner or credential: %j', async other => {
    connection({ credentialsEncrypted: envelope(other) });
    await expect(resolveAwsEc2ByocConfiguration(env, source)).rejects.toThrow('byoc_aws_not_ready');
  });
  it('rejects a foreign envelope scheme and purpose even when the plaintext is valid', async () => {
    connection({
      credentialsEncrypted: envelope(
        source,
        EC2_TEST_CONFIG,
        'byoc-aws-configuration-rsa-aes-256-gcm',
        'byoc-aws-configuration'
      ),
    });
    await expect(resolveAwsEc2ByocConfiguration(env, source)).rejects.toThrow('byoc_aws_not_ready');
  });
  it('rejects mixed AWS accounts in decrypted configuration', async () => {
    connection({
      credentialsEncrypted: envelope(source, {
        ...EC2_TEST_CONFIG,
        stackId: EC2_TEST_CONFIG.stackId.replace(/:\d{12}:/, ':999999999999:'),
      }),
    });
    await expect(resolveAwsEc2ByocConfiguration(env, source)).rejects.toThrow('byoc_aws_not_ready');
  });
  it('rejects an outdated template', async () => {
    connection({
      credentialsEncrypted: envelope(source, { ...EC2_TEST_CONFIG, templateVersion: 0 }),
    });
    await expect(resolveAwsEc2ByocConfiguration(env, source)).rejects.toThrow('byoc_aws_not_ready');
  });
  it('rejects an unready connection and a missing decryption key', async () => {
    connection({ setupStatus: 'building' });
    await expect(resolveAwsEc2ByocConfiguration(env, source)).rejects.toThrow('byoc_aws_not_ready');
    connection();
    await expect(
      resolveAwsEc2ByocConfiguration({ ...env, AGENT_ENV_VARS_PRIVATE_KEY: undefined }, source)
    ).rejects.toThrow('byoc_aws_not_ready');
  });
  describe('GCP KMS rows', () => {
    const aadOf = (owner: ByocSource) =>
      `byoc-aws-ec2-configuration:v1:${byocOwnerKey(owner)}:${owner.credentialId}`;
    const kmsOnly = (binding: ReturnType<typeof fakeKmsBinding>['binding']) =>
      ({ ...env, AGENT_ENV_VARS_PRIVATE_KEY: undefined, KMS_GCP: binding }) as Env;

    it.each([source, organization])(
      'opens a KMS row under the purpose AAD without the RSA key: %j',
      async owner => {
        const kms = fakeKmsBinding();
        const sealed = await kms.seal(
          'byoc-credentials',
          JSON.stringify(EC2_TEST_CONFIG),
          aadOf(owner)
        );
        connection({ credentialsEncrypted: sealed }, owner);
        await expect(resolveAwsEc2ByocConfiguration(kmsOnly(kms.binding), owner)).resolves.toEqual(
          EC2_TEST_CONFIG
        );
      }
    );

    it('refuses a KMS row copied from another owner', async () => {
      const kms = fakeKmsBinding();
      const other = { ...source, userId: 'oauth/other' };
      connection({
        credentialsEncrypted: await kms.seal(
          'byoc-credentials',
          JSON.stringify(EC2_TEST_CONFIG),
          aadOf(other)
        ),
      });
      await expect(
        resolveAwsEc2ByocConfiguration(kmsOnly(kms.binding), source)
      ).rejects.toMatchObject({ reason: 'byoc_aws_not_ready', retryable: false });
    });

    it('refuses a tampered KMS row without trying the RSA key', async () => {
      const kms = fakeKmsBinding();
      const sealed = await kms.seal(
        'byoc-credentials',
        JSON.stringify(EC2_TEST_CONFIG),
        aadOf(source)
      );
      connection({ credentialsEncrypted: { ...sealed, tag: 'AAAA' } });
      await expect(
        resolveAwsEc2ByocConfiguration({ ...env, KMS_GCP: kms.binding } as Env, source)
      ).rejects.toMatchObject({ reason: 'byoc_aws_not_ready', retryable: false });
      expect(kms.calls).toEqual([]);
    });

    it('refuses a KMS row where the Worker has no KMS binding', async () => {
      const kms = fakeKmsBinding();
      connection({
        credentialsEncrypted: await kms.seal(
          'byoc-credentials',
          JSON.stringify(EC2_TEST_CONFIG),
          aadOf(source)
        ),
      });
      await expect(resolveAwsEc2ByocConfiguration(env, source)).rejects.toThrow(
        'byoc_aws_not_ready'
      );
    });
  });
  it('reports a missing connection without another lookup', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(resolveAwsEc2ByocConfiguration(env, source)).rejects.toThrow(
      'byoc_credential_missing'
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('decrypts a preloaded connection without fetching it again', async () => {
    const fetcher = connection();
    const preloaded = await fetchAwsByocConnection(env, source, source.credentialId);
    fetcher.mockClear();
    await expect(decryptAwsEc2ByocConfiguration(env, source, preloaded)).resolves.toEqual(
      EC2_TEST_CONFIG
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects a preloaded connection for another owner or credential', async () => {
    connection();
    const preloaded = await fetchAwsByocConnection(env, source, source.credentialId);
    await expect(
      decryptAwsEc2ByocConfiguration(env, { ...source, userId: 'oauth/other' }, preloaded)
    ).rejects.toThrow('byoc_aws_not_ready');
    await expect(
      decryptAwsEc2ByocConfiguration(
        env,
        { ...source, credentialId: '33333333-3333-4333-8333-333333333333' },
        preloaded
      )
    ).rejects.toThrow('byoc_aws_not_ready');
  });
  it('refuses backend redirects without forwarding internal authentication', async () => {
    const transport = vi.fn<typeof fetch>(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://other.example/' } })
    );
    vi.stubGlobal('fetch', transport);
    await expect(fetchAwsByocConnection(env, source)).rejects.toThrow('byoc_aws_not_ready');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ redirect: 'manual' }));
  });
  it('keeps a transient private-key read retryable and a missing key terminal', async () => {
    const keyEnv = (reason: 'unavailable' | 'not_granted') =>
      ({
        ...env,
        AGENT_ENV_VARS_PRIVATE_KEY: {
          get: async () => {
            throw new SecretUnavailableError(reason);
          },
        },
      }) as unknown as Env;
    connection();
    await expect(
      resolveAwsEc2ByocConfiguration(keyEnv('unavailable'), source)
    ).rejects.toMatchObject({ name: 'SecretUnavailableError', retryable: true });
    connection();
    await expect(
      resolveAwsEc2ByocConfiguration(keyEnv('not_granted'), source)
    ).rejects.toMatchObject({ reason: 'byoc_aws_not_ready', retryable: false });
  });
  it('keeps a body read failure retryable and a malformed body final', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('terminated'));
              },
            }),
            { status: 200 }
          )
      )
    );
    await expect(fetchAwsByocConnection(env, source)).rejects.toMatchObject({
      reason: 'byoc_aws_not_ready',
      retryable: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not json', { status: 200 }))
    );
    await expect(fetchAwsByocConnection(env, source)).rejects.toMatchObject({
      reason: 'byoc_aws_not_ready',
      retryable: false,
    });
  });
  it('marks a transient backend lookup retryable and a rejected one final', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down');
      })
    );
    await expect(fetchAwsByocConnection(env, source)).rejects.toMatchObject({
      reason: 'byoc_aws_not_ready',
      retryable: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503 }))
    );
    await expect(fetchAwsByocConnection(env, source)).rejects.toMatchObject({
      reason: 'byoc_aws_not_ready',
      retryable: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 401 }))
    );
    await expect(fetchAwsByocConnection(env, source)).rejects.toMatchObject({
      reason: 'byoc_aws_not_ready',
      retryable: false,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 422 }))
    );
    await expect(fetchAwsByocConnection(env, source)).rejects.toMatchObject({
      reason: 'byoc_aws_not_ready',
      retryable: false,
    });
  });
  describe('production STS', () => {
    const MINTED = 'minted.byoc.token';
    function mintBinding() {
      return {
        getBundle: vi.fn(async () => ({
          status: 'ok' as const,
          workload: 'cloud-agent-next',
          environment: 'production' as const,
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: new Date().toISOString(),
          secrets: {},
          missing: [],
        })),
        mintTokens: vi.fn(async (request: MintRequest) => ({
          status: 'ok' as const,
          tokens: request.tokens.map(({ audience, scope }) => ({
            status: 'issued' as const,
            audience,
            scope,
            token: MINTED,
            jti: 'jti-byoc',
            expiresAt: Math.floor(Date.now() / 1000) + 300,
          })),
        })),
      };
    }

    it('opens a KMS connection with only a BYOC read token', async () => {
      const kms = fakeKmsBinding();
      connection({
        credentialsEncrypted: await kms.seal(
          'byoc-credentials',
          JSON.stringify(EC2_TEST_CONFIG),
          `byoc-aws-ec2-configuration:v1:${byocOwnerKey(source)}:${source.credentialId}`
        ),
      });
      const STS = mintBinding();
      const internal = vi.fn(async () => 'internal-secret');
      const stsEnv = {
        ...env,
        KMS_GCP: kms.binding,
        KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
        ENVIRONMENT: 'production',
        INTERNAL_API_SECRET_PROD: { get: internal },
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        STS,
      } as Env;

      await expect(resolveAwsEc2ByocConfiguration(stsEnv, source)).resolves.toEqual(
        EC2_TEST_CONFIG
      );
      expect(STS.mintTokens).toHaveBeenCalledWith(
        { tokens: [STS_WEB_BYOC_CREDENTIALS_READ] },
        expect.any(String)
      );
      expect(vi.mocked(fetch).mock.calls[0]?.[1]?.headers).toEqual({
        authorization: `Bearer ${MINTED}`,
      });
      expect(internal).not.toHaveBeenCalled();
      expect(STS.getBundle).not.toHaveBeenCalled();
    });

    it('rejects a legacy connection without reading the RSA key or the STS bundle', async () => {
      const kms = fakeKmsBinding();
      const STS = mintBinding();
      const readKey = vi.fn(() => keys.privateKey);
      connection();
      const stsEnv = {
        ...env,
        KMS_GCP: kms.binding,
        KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
        STS,
        get AGENT_ENV_VARS_PRIVATE_KEY() {
          return readKey();
        },
      } as Env;

      await expect(resolveAwsEc2ByocConfiguration(stsEnv, source)).rejects.toMatchObject({
        reason: 'byoc_aws_not_ready',
        retryable: false,
      });
      expect(readKey).not.toHaveBeenCalled();
      expect(STS.getBundle).not.toHaveBeenCalled();
      expect(kms.calls).toEqual([]);
    });

    it('never sends a token to a backend outside the web production origins', async () => {
      connection();
      const STS = mintBinding();
      await expect(
        fetchAwsByocConnection({ ...env, ENVIRONMENT: 'production', STS } as Env, source)
      ).rejects.toThrow('byoc_aws_not_ready');
      expect(STS.mintTokens).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});
