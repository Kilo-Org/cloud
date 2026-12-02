import type { BundleBinding } from '@kilocode/secrets-client';
import { describe, expect, it } from 'vitest';
import type { KiloClawEnv } from '../types';
import { northflankClientConfig } from './config';

function fixture(edgeValue: string): KiloClawEnv {
  const binding: BundleBinding = {
    async getBundle() {
      return {
        status: 'ok',
        workload: 'kiloclaw',
        environment: 'production',
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-01-01T00:00:00.000Z',
        secrets: {
          NF_API_TOKEN: { value: 'broker-api-fixture', version: 1 },
          NF_EDGE_HEADER_VALUE: { value: edgeValue, version: 1 },
        },
        missing: [],
      };
    },
  };
  return {
    NF_REGION: 'fixture-region',
    NF_DEPLOYMENT_PLAN: 'fixture-plan',
    NF_EDGE_HEADER_NAME: 'x-fixture-edge',
    NF_API_TOKEN: 'legacy-api-fixture',
    NF_EDGE_HEADER_VALUE: 'legacy-edge-fixture',
    PROVIDER_SECRETS_SOURCE: 'sts',
    STS: binding,
  } as KiloClawEnv;
}

describe('Northflank provider credential custody', () => {
  it('uses the broker values for API calls and ingress and redacts the broker ingress value', async () => {
    await expect(northflankClientConfig(fixture('broker-edge-fixture'))).resolves.toMatchObject({
      apiToken: 'broker-api-fixture',
      edgeHeaderName: 'x-fixture-edge',
      edgeHeaderValue: 'broker-edge-fixture',
      redactValues: ['broker-edge-fixture'],
    });
  });

  it('does not fall back to a configured legacy ingress value when the broker value is empty', async () => {
    await expect(northflankClientConfig(fixture(''))).rejects.toThrow('NF_EDGE_HEADER_VALUE');
  });
});
