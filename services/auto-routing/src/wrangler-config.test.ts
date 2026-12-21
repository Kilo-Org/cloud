import { AUTO_ROUTING_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys rather than the raw file.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('auto-routing wrangler.jsonc', () => {
  it('serves the production custom domain on the canonical production origin host', () => {
    const production = unstable_readConfig({ config });
    const origin = new URL(AUTO_ROUTING_PRODUCTION_ORIGIN);

    expect(origin.protocol).toBe('https:');
    expect(production.routes).toEqual([
      { pattern: origin.host, zone_name: 'kiloapps.io', custom_domain: true },
    ]);
  });
});
