import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { MODEL_EVAL_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';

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
      STS_RESOURCE_ORIGIN: MODEL_EVAL_INGEST_PRODUCTION_ORIGIN,
    });
    expect(production.services).toEqual([
      { binding: 'BENCH_DASHBOARD', service: 'kilo-bench-dashboard', entrypoint: 'Dashboard' },
    ]);
    expect(production.secrets_store_secrets).toEqual([]);
    expect(production.triggers).toEqual({ crons: ['*/15 * * * *'] });
    expect(production.logpush).toBe(true);
    // The deploy attaches the custom domain beside the workers.dev name the sender calls.
    expect(production.workers_dev).toBe(true);
    expect(production.routes).toEqual([
      { pattern: 'model-eval-ingest.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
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
    // Read the two keys a deploy can apply, since a config without them can resolve with no
    // `routes` at all: the dev block must not inherit the production custom domain under either.
    const devRoutes: { routes?: readonly unknown[]; route?: unknown } = dev;
    expect(devRoutes.routes ?? (devRoutes.route === undefined ? [] : [devRoutes.route])).toEqual(
      []
    );
  });
});
