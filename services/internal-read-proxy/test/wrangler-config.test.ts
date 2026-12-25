import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);
const testConfig = fileURLToPath(new URL('../wrangler.test.jsonc', import.meta.url).href);
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/;

describe('internal-read-proxy wrangler configuration', () => {
  it('keeps account_id and vars.CLOUDFLARE_ACCOUNT_ID in parity in production', () => {
    const production = unstable_readConfig({ config });

    expect(production.account_id).toMatch(ACCOUNT_ID_PATTERN);
    expect(production.vars?.CLOUDFLARE_ACCOUNT_ID).toBe(production.account_id);
  });

  it('declares the production Cloudflare account ID for integration tests', () => {
    const production = unstable_readConfig({ config });
    const test = unstable_readConfig({ config: testConfig });

    expect(test.vars?.CLOUDFLARE_ACCOUNT_ID).toMatch(ACCOUNT_ID_PATTERN);
    expect(test.vars?.CLOUDFLARE_ACCOUNT_ID).toBe(production.account_id);
  });
});
