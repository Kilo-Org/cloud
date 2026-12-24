import { fileURLToPath } from 'node:url';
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
      { pattern: 'o11y.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
  });
});
