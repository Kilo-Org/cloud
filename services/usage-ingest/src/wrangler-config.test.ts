import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file,
// so a route or subdomain switch a block silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('usage-ingest wrangler.jsonc ingress', () => {
  it('serves the custom domain beside the workers.dev name its callers use', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('usage-ingest');
    expect(production.routes).toEqual([
      { pattern: 'usage-ingest.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
    // Every publisher and the challenge origin in src/sts.ts name the workers.dev address, so the
    // subdomain stays on: turning it off before those callers move breaks production (IMP-20).
    expect(production.workers_dev).toBe(true);
    expect(production.preview_urls).toBe(false);
  });

  it('attaches no route to staging', () => {
    const staging = unstable_readConfig({ config, env: 'staging' });

    expect(staging.name).toBe('usage-ingest-staging');
    // A top-level route is inherited into every environment unless its block clears it. Read the
    // two keys a deploy can apply, since a cleared list can resolve with no `routes` at all.
    const stagingRoutes: { routes?: readonly unknown[]; route?: unknown } = staging;
    expect(
      stagingRoutes.routes ?? (stagingRoutes.route === undefined ? [] : [stagingRoutes.route])
    ).toEqual([]);
    expect(staging.workers_dev).toBe(true);
  });
});
