import {
  assertStsSecretReaderContract,
  makeBundleBinding,
  makeOkBundle,
  TEST_STS_BROKER_HMAC_KEY,
} from '@kilocode/secrets-client/testing';
import { readAiAttributionSecret, type AiAttributionSecretName } from './secrets';

const NAMES: AiAttributionSecretName[] = ['NEXTAUTH_SECRET', 'AI_ATTRIBUTION_ADMIN_SECRET'];

describe('readAiAttributionSecret', () => {
  it('enforces the shared STS secret reader contract', async () => {
    await assertStsSecretReaderContract({
      workload: 'kilo-ai-attribution',
      names: NAMES,
      missingName: 'AI_ATTRIBUTION_ADMIN_SECRET',
      readSecret: readAiAttributionSecret,
      buildEnv: sts => ({ STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY, STS: sts }),
      noStsEnv: {
        STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
        ENVIRONMENT: 'production',
        NEXTAUTH_SECRET: 'unused-dev-value',
      },
    });
  });

  it('keeps the existing dev binding names without consulting STS', async () => {
    const sts = makeBundleBinding(
      makeOkBundle('kilo-ai-attribution', { NEXTAUTH_SECRET: 'bundle-nextauth' })
    );
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
      ENVIRONMENT: 'development',
      NEXTAUTH_SECRET: 'dev-jwt-value',
      ADMIN_SECRET: { get: async () => 'dev-admin-value' },
      STS: sts.binding,
    };
    expect(await readAiAttributionSecret(env, 'NEXTAUTH_SECRET')).toBe('dev-jwt-value');
    expect(await readAiAttributionSecret(env, 'AI_ATTRIBUTION_ADMIN_SECRET')).toBe(
      'dev-admin-value'
    );
    expect(sts.getCalls()).toBe(0);
  });
});
