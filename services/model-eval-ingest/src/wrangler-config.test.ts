import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file,
// so a variable or binding the dev environment silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('model-eval-ingest wrangler.jsonc secrets', () => {
  it('configures the production STS issuer and its canonical origin', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('model-eval-ingest');
    expect(production.targetEnvironment).toBeUndefined();
    expect(production.vars).toEqual({
      ENVIRONMENT: 'production',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://model-eval-ingest.engineering-e11.workers.dev',
    });
    expect(production.services).toEqual([
      { binding: 'BENCH_DASHBOARD', service: 'kilo-bench-dashboard', entrypoint: 'Dashboard' },
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
        props: { caller: 'model-eval-ingest' },
      },
    ]);
    expect(production.secrets_store_secrets).toEqual([]);
    expect(production.triggers).toEqual({ crons: ['*/15 * * * *'] });
    expect(production.logpush).toBe(true);
  });

  it('does not inherit production STS credentials or issuer configuration into dev', () => {
    const dev = unstable_readConfig({ config, env: 'dev' });

    expect(dev.name).toBe('model-eval-ingest-dev');
    expect(dev.targetEnvironment).toBe('dev');
    expect(dev.vars).toEqual({ ENVIRONMENT: 'development' });
    expect(dev.services).toEqual([
      { binding: 'BENCH_DASHBOARD', service: 'kilo-bench-dashboard-dev', entrypoint: 'Dashboard' },
    ]);
    expect(dev.secrets_store_secrets).toEqual([]);
    expect(dev.triggers).toEqual({ crons: [] });
    expect(dev.logpush).toBe(true);
  });
});
