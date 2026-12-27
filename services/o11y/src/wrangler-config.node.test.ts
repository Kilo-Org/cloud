import { fileURLToPath } from 'node:url';
import { O11Y_LOCAL_PORT, O11Y_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig, unstable_readConfig } from 'wrangler';
import { z } from 'zod';

// Resolves the deploy config's routes and the raw checked-in local port so both stay aligned
// with the shared o11y origins.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('o11y wrangler.jsonc', () => {
  it('serves production only on its custom domain', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('o11y');
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
    expect(production.routes).toEqual([
      {
        pattern: new URL(O11Y_PRODUCTION_ORIGIN).hostname,
        zone_name: 'kiloapps.io',
        custom_domain: true,
      },
    ]);
  });

  it('serves local development on the shared o11y port', () => {
    const { dev } = z
      .looseObject({ dev: z.looseObject({ port: z.number() }) })
      .parse(experimental_readRawConfig({ config }).rawConfig);
    expect(dev.port).toBe(O11Y_LOCAL_PORT);
  });
});
