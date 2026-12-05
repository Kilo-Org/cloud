import { EVENT_SERVICE_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys rather than the raw file.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('event-service wrangler.jsonc', () => {
  it('deploys dual bearer acceptance with the production feed and existing secret bindings', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('event-service');
    // Only the top level deploys; deploy-workers.yml refuses an environment the file lacks.
    expect(production.definedEnvironments).toEqual([]);
    expect(production.vars).toEqual({
      WORKER_ENV: 'production',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: EVENT_SERVICE_PRODUCTION_ORIGIN,
      USER_BEARER_ACCEPT: 'legacy-and-uts',
    });
    expect(production.services).toEqual([
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
        props: { caller: 'event-service' },
      },
      {
        binding: 'UTS_FEED',
        service: 'uts-feed',
        entrypoint: 'FeedReader',
        props: { caller: 'event-service' },
      },
    ]);
    expect(production.secrets_store_secrets).toEqual([
      {
        binding: 'NEXTAUTH_SECRET',
        store_id: '342a86d9e3a94da698e82d0c6e2a36f0',
        secret_name: 'NEXTAUTH_SECRET_PROD',
      },
    ]);
  });
});
