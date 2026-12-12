import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather than the raw file.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

describe('code-review-infra wrangler.jsonc ingress', () => {
  it('serves the custom domain beside the workers.dev name its callers use', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('kilo-code-review-worker');
    expect(production.definedEnvironments).toEqual([]);
    expect(production.routes).toEqual([
      { pattern: 'code-review.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
    // The web sender and the receiver's STS resource origin (src/backend-auth.ts) name the
    // workers.dev address, so the subdomain stays on until those callers move (IMP-20).
    expect(production.workers_dev).toBe(true);
  });
});
