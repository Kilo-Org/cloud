import { fileURLToPath } from 'node:url';
import {
  O11Y_API_METRICS_DATASET,
  O11Y_LOCAL_PORT,
  O11Y_PRODUCTION_ORIGIN,
  O11Y_SESSION_METRICS_DATASET,
} from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig, unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys rather than the raw file.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('o11y wrangler.jsonc', () => {
  it('serves production only on its custom domain', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('o11y');
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
    expect(production.routes).toEqual([
      { pattern: 'o11y.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
  });

  it('matches the shared production origin and local port', () => {
    const raw = experimental_readRawConfig({ config }).rawConfig as {
      dev: { port: number };
      routes: Array<{ pattern: string }>;
    };
    expect(raw.routes[0]?.pattern).toBe(new URL(O11Y_PRODUCTION_ORIGIN).hostname);
    expect(raw.dev.port).toBe(O11Y_LOCAL_PORT);
  });

  it('binds analytics engine datasets to the shared o11y dataset names', () => {
    const production = unstable_readConfig({ config });
    const local = unstable_readConfig({ config, env: 'local' });

    expect(production.analytics_engine_datasets).toEqual([
      { binding: 'O11Y_API_METRICS', dataset: O11Y_API_METRICS_DATASET },
      { binding: 'O11Y_SESSION_METRICS', dataset: O11Y_SESSION_METRICS_DATASET },
    ]);
    expect(local.analytics_engine_datasets).toEqual([
      { binding: 'O11Y_API_METRICS', dataset: `${O11Y_API_METRICS_DATASET}_local` },
      { binding: 'O11Y_SESSION_METRICS', dataset: `${O11Y_SESSION_METRICS_DATASET}_local` },
    ]);
  });
});
