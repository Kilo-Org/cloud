import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys rather than the raw file. Scope: the environment
// that fixes the secret source (src/secrets.ts), and every binding a secret read can reach.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('event-service wrangler.jsonc secrets', () => {
  it('runs `production` with STS and the Secrets Store binding, without a source setting', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('event-service');
    // Only the top level deploys; deploy-workers.yml refuses an environment the file lacks.
    expect(production.definedEnvironments).toEqual([]);
    expect(production.vars).toEqual({ WORKER_ENV: 'production' });
    expect(production.services).toEqual([
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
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
