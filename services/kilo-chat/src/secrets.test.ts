import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { verifyBrokerCallerProof } from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  readKiloChatInternalApiSecret,
  readKiloChatSecret,
  type KiloChatSecretName,
} from './secrets';

const NAMES: KiloChatSecretName[] = [
  'NEXTAUTH_SECRET',
  'GATEWAY_TOKEN_SECRET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kilo-chat',
    environment: 'production' as const,
    etag: ETAG,
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle({ NEXTAUTH_SECRET: 'bundle-nexauth' })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readKiloChatSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(
      await readKiloChatSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it.each([
    { environment: 'development', caller: 'kilo-chat-local' },
    { environment: 'production', caller: 'kilo-chat' },
  ] as const)(
    'uses the $environment broker identity when signing',
    async ({ environment, caller }) => {
      const key = 'kilo-chat-test-broker-key-that-is-long-enough-01234567890';
      const getBundle: BundleBinding['getBundle'] = async (_request, proof) => {
        const valid = await verifyBrokerCallerProof(key, 'getBundle', environment, caller, proof);
        return valid
          ? { ...okBundle({ NEXTAUTH_SECRET: 'bundle-value' }), environment, workload: caller }
          : { status: 'denied', reason: 'identity_rejected' };
      };

      await expect(
        readKiloChatSecret(
          { STS: { getBundle }, WORKER_ENV: environment, STS_BROKER_CALLER_HMAC_KEY: key },
          'NEXTAUTH_SECRET'
        )
      ).resolves.toBe('bundle-value');
    }
  );

  it.each([undefined, ''])('refuses the local broker read with no key (%j)', async key => {
    const sts = stsBinding();
    await expect(
      readKiloChatSecret(
        { STS: sts.binding, WORKER_ENV: 'development', STS_BROKER_CALLER_HMAC_KEY: key },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow('STS_BROKER_CALLER_HMAC_KEY is missing');
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['NEXTAUTH_SECRET']));
    await expect(
      readKiloChatSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(
      readKiloChatSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          NEXTAUTH_SECRET: 'unused-local-value',
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nexauth' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };
    expect(await readKiloChatSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nexauth');
    expect(await readKiloChatSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nexauth');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});

describe('readKiloChatInternalApiSecret', () => {
  it('reads the local profile binding, plain or wrapped', async () => {
    const local = { KILO_CHAT_LOCAL_SECRET_BINDINGS: 'true', INTERNAL_API_SECRET: 'plain' };
    expect(await readKiloChatInternalApiSecret(local)).toBe('plain');
    expect(
      await readKiloChatInternalApiSecret({
        KILO_CHAT_LOCAL_SECRET_BINDINGS: 'true',
        INTERNAL_API_SECRET: { get: async () => 'stored' },
      })
    ).toBe('stored');
  });

  it('refuses every other profile without reading the STS bundle', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    await expect(
      readKiloChatInternalApiSecret({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: sts.binding,
        INTERNAL_API_SECRET: 'plain',
      })
    ).rejects.toThrow(/local secret profile/);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});
