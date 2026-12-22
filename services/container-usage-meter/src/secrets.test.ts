import { describe, expect, it, vi } from 'vitest';
import {
  containerUsageMeterBrokerProof,
  readContainerUsageMeterSecret,
  secretsSource,
} from './secrets';

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get }, get };
}

describe('secretsSource', () => {
  it('fixes production on STS and development on the Secrets Store', () => {
    expect(secretsSource({ WORKER_ENV: 'production' })).toBe('sts');
    expect(secretsSource({ WORKER_ENV: 'development' })).toBe('secrets-store');
  });

  it.each([undefined, '', 'staging', 'sts', 'secrets-store', 'Production'])(
    'has no source for WORKER_ENV %s',
    workerEnv => {
      expect(secretsSource({ WORKER_ENV: workerEnv })).toBeUndefined();
    }
  );
});

describe('containerUsageMeterBrokerProof', () => {
  const key = 'synthetic-sts-worker-test-broker-key';

  it('selects the broker environment from WORKER_ENV', () => {
    expect(
      containerUsageMeterBrokerProof({
        STS_BROKER_CALLER_HMAC_KEY: key,
        WORKER_ENV: 'production',
      })
    ).toEqual({ key, caller: 'container-usage-meter', environment: 'production' });
    expect(
      containerUsageMeterBrokerProof({
        STS_BROKER_CALLER_HMAC_KEY: key,
        WORKER_ENV: 'development',
      })
    ).toEqual({ key, caller: 'container-usage-meter', environment: 'development' });
  });

  it.each([undefined, '', 'staging', 'sts', 'secrets-store', 'Production'])(
    'refuses WORKER_ENV %s without building a proof',
    workerEnv => {
      expect(() =>
        containerUsageMeterBrokerProof({
          STS_BROKER_CALLER_HMAC_KEY: key,
          WORKER_ENV: workerEnv,
        })
      ).toThrow('WORKER_ENV must be either "production" or "development"');
    }
  );
});

describe('readContainerUsageMeterSecret', () => {
  it('refuses the legacy secret in production and reads no store', async () => {
    const store = storeSecret('legacy-value');

    await expect(
      readContainerUsageMeterSecret({
        INTERNAL_API_SECRET_PROD: store.secret,
        WORKER_ENV: 'production',
      })
    ).rejects.toMatchObject({ reason: 'not_granted' });
    expect(store.get).not.toHaveBeenCalled();
  });

  it('reads development from the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const env = { INTERNAL_API_SECRET_PROD: store.secret, WORKER_ENV: 'development' };

    expect(await readContainerUsageMeterSecret(env)).toBe('legacy-value');
    expect(store.get).toHaveBeenCalledOnce();
  });

  it('reads a plain .dev.vars string in development', async () => {
    expect(
      await readContainerUsageMeterSecret({
        INTERNAL_API_SECRET_PROD: 'plain-value',
        WORKER_ENV: 'development',
      })
    ).toBe('plain-value');
  });

  it.each([undefined, 'staging', 'sts', 'secrets-store'])(
    'refuses every read and reads no store when WORKER_ENV is %s',
    async workerEnv => {
      const store = storeSecret('legacy-value');

      await expect(
        readContainerUsageMeterSecret({
          INTERNAL_API_SECRET_PROD: store.secret,
          WORKER_ENV: workerEnv,
        })
      ).rejects.toThrow(/WORKER_ENV must be either "production" or "development"/);
      expect(store.get).not.toHaveBeenCalled();
    }
  );

  it('fails closed in development when the legacy binding is absent', async () => {
    await expect(readContainerUsageMeterSecret({ WORKER_ENV: 'development' })).rejects.toThrow(
      /INTERNAL_API_SECRET_PROD is not configured/
    );
  });
});
