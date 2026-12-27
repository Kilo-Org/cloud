import { fileURLToPath } from 'node:url';
import { O11Y_LOCAL_PORT, O11Y_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys rather than the raw file.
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
    const production = unstable_readConfig({ config });
    expect(production.dev?.port).toBe(O11Y_LOCAL_PORT);
  });
});
