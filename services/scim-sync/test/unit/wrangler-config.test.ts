import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys rather than the raw file.
const config = fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url).href);

describe('scim-sync wrangler.jsonc', () => {
  it('gives the unauthenticated status route no HTTP ingress', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('cloudflare-scim-sync');
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
    expect(production.route).toBeUndefined();
    expect(production.routes ?? []).toEqual([]);
  });
});
