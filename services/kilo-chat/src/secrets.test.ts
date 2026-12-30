import type { BundleBinding } from '@kilocode/secrets-client';
import {
  assertStsSecretReaderContract,
  makeBundleBinding,
  makeOkBundle,
  TEST_STS_BROKER_HMAC_KEY,
} from '@kilocode/secrets-client/testing';
import { verifyBrokerCallerProof } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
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

describe('readKiloChatSecret', () => {
  it('enforces the shared STS secret reader contract', async () => {
    await assertStsSecretReaderContract({
      workload: 'kilo-chat',
      names: NAMES,
      missingName: 'NEXTAUTH_SECRET',
      readSecret: readKiloChatSecret,
      buildEnv: sts => ({ STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY, STS: sts }),
      noStsEnv: {
        STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
        NEXTAUTH_SECRET: 'unused-local-value',
      },
    });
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
          ? makeOkBundle(caller, { NEXTAUTH_SECRET: 'bundle-value' }, [], { environment })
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
    const sts = makeBundleBinding(
      makeOkBundle('kilo-chat', { NEXTAUTH_SECRET: 'bundle-nextauth' })
    );
    await expect(
      readKiloChatSecret(
        { STS: sts.binding, WORKER_ENV: 'development', STS_BROKER_CALLER_HMAC_KEY: key },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow('STS_BROKER_CALLER_HMAC_KEY is missing');
    expect(sts.getCalls()).toBe(0);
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
    const sts = makeBundleBinding(
      makeOkBundle('kilo-chat', { INTERNAL_API_SECRET: 'bundle-internal' })
    );
    await expect(
      readKiloChatInternalApiSecret({
        STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
        STS: sts.binding,
        INTERNAL_API_SECRET: 'plain',
      })
    ).rejects.toThrow(/local secret profile/);
    expect(sts.getCalls()).toBe(0);
  });
});
