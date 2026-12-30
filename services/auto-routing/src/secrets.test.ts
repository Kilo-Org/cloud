import { describe, expect, it } from 'vitest';
import {
  assertStsSecretReaderContract,
  makeBundleBinding,
  makeOkBundle,
  TEST_STS_BROKER_HMAC_KEY,
} from '@kilocode/secrets-client/testing';
import type { StsBinding } from '@kilocode/worker-utils/sts-sender';
import { readAutoRoutingSecret, type AutoRoutingSecretName } from './secrets';

const NAMES: AutoRoutingSecretName[] = [
  'INTERNAL_API_SECRET',
  'OPENROUTER_API_KEY',
  'O11Y_CF_AE_API_TOKEN',
  'NEXTAUTH_SECRET',
  'AUTO_ROUTING_DECISION_SECRET',
  'AI_GATEWAY_PROVIDER_API_KEY',
];

describe('readAutoRoutingSecret', () => {
  it('enforces the shared STS secret reader contract', async () => {
    await assertStsSecretReaderContract({
      workload: 'auto-routing',
      names: NAMES,
      missingName: 'OPENROUTER_API_KEY',
      readSecret: readAutoRoutingSecret,
      buildEnv: sts => ({
        STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
        STS: sts as unknown as StsBinding,
      }),
      noStsEnv: {},
    });
  });

  it('still serves the other secrets while the regional classifier key is missing', async () => {
    const sts = makeBundleBinding(
      makeOkBundle('auto-routing', { OPENROUTER_API_KEY: 'sk-or' }, ['AI_GATEWAY_PROVIDER_API_KEY'])
    );
    await expect(
      readAutoRoutingSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: TEST_STS_BROKER_HMAC_KEY,
          STS: sts.binding as unknown as StsBinding,
        },
        'OPENROUTER_API_KEY'
      )
    ).resolves.toBe('sk-or');
  });
});
