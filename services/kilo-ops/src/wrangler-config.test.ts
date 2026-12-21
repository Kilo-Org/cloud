import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file,
// so a flag left unset and defaulted by Cloudflare is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('kilo-ops wrangler.jsonc ingress', () => {
  it('keeps production reachable only through ops.kiloapps.io', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('kilo-ops');
    expect(production.targetEnvironment).toBeUndefined();
    expect(production.workers_dev).toBe(false);
    expect(production.preview_urls).toBe(false);
    expect(production.routes).toEqual([{ pattern: 'ops.kiloapps.io/*', zone_name: 'kiloapps.io' }]);
  });

  it('keeps env.dev off production ingress', () => {
    const dev = unstable_readConfig({ config, env: 'dev' });

    expect(dev.targetEnvironment).toBe('dev');
    expect(dev.workers_dev).toBe(false);
    expect(dev.preview_urls).toBe(false);
    expect(dev.routes).toEqual([]);
    expect(dev.route).toBeUndefined();
  });
});
