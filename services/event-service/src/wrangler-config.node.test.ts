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
    });
    const { hostname, protocol } = new URL(EVENT_SERVICE_PRODUCTION_ORIGIN);
    expect(protocol).toBe('https:');
    expect(production.routes).toEqual([
      {
        pattern: hostname,
        zone_name: hostname.split('.').slice(1).join('.'),
        custom_domain: true,
      },
    ]);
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
    expect(production.secrets_store_secrets).toEqual([]);
  });

  it('persists console logs and ships full telemetry via Logpush without duplicate invocation logs', () => {
    const production = unstable_readConfig({ config });

    expect(production.logpush).toBe(true);
    expect(production.observability).toEqual({
      enabled: true,
      logs: { enabled: true, invocation_logs: false },
      traces: { enabled: false },
    });
  });
});
