import { describe, expect, it } from 'vitest';
import { gmailPushBrokerProof } from './secrets';

describe('gmailPushBrokerProof', () => {
  const key = 'synthetic-sts-worker-test-broker-key';

  it('selects the broker environment from WORKER_ENV', () => {
    expect(
      gmailPushBrokerProof({ STS_BROKER_CALLER_HMAC_KEY: key, WORKER_ENV: 'production' })
    ).toEqual({ key, caller: 'cloudflare-gmail-push', environment: 'production' });
    expect(
      gmailPushBrokerProof({ STS_BROKER_CALLER_HMAC_KEY: key, WORKER_ENV: 'development' })
    ).toEqual({ key, caller: 'cloudflare-gmail-push', environment: 'development' });
  });

  it.each([undefined, '', 'staging', 'sts', 'dev', 'Production'])(
    'refuses WORKER_ENV %j without building a proof',
    environment => {
      expect(() =>
        gmailPushBrokerProof({ STS_BROKER_CALLER_HMAC_KEY: key, WORKER_ENV: environment })
      ).toThrow('WORKER_ENV must be either "production" or "development"');
    }
  );
});
