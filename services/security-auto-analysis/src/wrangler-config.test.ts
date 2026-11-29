import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolved from this file, so the read finds the service's own production config whatever
// directory the suite starts in.
const production = unstable_readConfig({
  config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
});

describe('security-auto-analysis wrangler.jsonc', () => {
  // Required only while the comparison samples: it registers a `waitUntil` on the owner queue
  // once per isolate, so the batch must not wait for it, and the legacy source must keep
  // serving. Turning sampling off or removing it drops the requirement instead of failing CI.
  it('keeps the queue no-wait opt-in while the comparison samples from the legacy source', () => {
    if (production.vars?.SECRETS_COMPARE_ENABLED !== 'true') return;
    expect(production.vars).toMatchObject({ SECRETS_SOURCE: 'secrets-store' });
    expect(production.compatibility_flags).toContain('queue_consumer_no_wait_for_wait_until');
  });
});
