import { describe, expect, it } from 'vitest';
import {
  assertStsSecretReaderContract,
  makeBundleBinding,
  makeOkBundle,
  TEST_STS_BROKER_HMAC_KEY,
} from '@kilocode/secrets-client/testing';
import { readScimSyncSecret, stsBrokerProof, type ScimSyncSecretName } from './secrets';
import { SCIM_SYNC_WORKLOAD } from './util/constants';

const NAMES: ScimSyncSecretName[] = ['WORKOS_API_KEY'];

describe('readScimSyncSecret', () => {
  it('proves the canonical workload identity to STS', () => {
    expect(stsBrokerProof({ STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY })).toMatchObject({
      caller: SCIM_SYNC_WORKLOAD,
    });
  });

  it('enforces the shared STS secret reader contract', async () => {
    await assertStsSecretReaderContract({
      workload: SCIM_SYNC_WORKLOAD,
      names: NAMES,
      missingName: 'WORKOS_API_KEY',
      readSecret: readScimSyncSecret,
      buildEnv: sts => ({ STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY, STS: sts }),
      noStsEnv: {
        STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
        ENVIRONMENT: 'production',
        WORKOS_API_KEY: 'unused-staging-value',
      },
    });
  });

  it('refuses the legacy internal secret in production and opens no bundle', async () => {
    const sts = makeBundleBinding(
      makeOkBundle(SCIM_SYNC_WORKLOAD, { INTERNAL_API_SECRET: 'bundle-internal' })
    );

    await expect(
      readScimSyncSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
          ENVIRONMENT: 'production',
          STS: sts.binding,
        },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toMatchObject({ reason: 'not_granted' });
    expect(sts.getCalls()).toBe(0);
  });

  it.each<ScimSyncSecretName>(['WORKOS_API_KEY', 'INTERNAL_API_SECRET'])(
    'reads %s from its binding in development without calling STS',
    async name => {
      const sts = makeBundleBinding(
        makeOkBundle(SCIM_SYNC_WORKLOAD, { WORKOS_API_KEY: 'bundle-workos' })
      );
      const env = {
        STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
        ENVIRONMENT: 'development',
        [name]: 'development-value',
        STS: sts.binding,
      };

      expect(await readScimSyncSecret(env, name)).toBe('development-value');
      expect(sts.getCalls()).toBe(0);
    }
  );

  it('reads WORKOS_API_KEY from STS in development when no direct binding is present', async () => {
    const sts = makeBundleBinding(
      makeOkBundle(SCIM_SYNC_WORKLOAD, { WORKOS_API_KEY: 'bundle-workos' })
    );
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
      ENVIRONMENT: 'development',
      STS: sts.binding,
    };

    expect(await readScimSyncSecret(env, 'WORKOS_API_KEY')).toBe('bundle-workos');
    expect(sts.getCalls()).toBe(1);
  });
});
