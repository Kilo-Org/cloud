import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// The package's test script runs from this service's directory, so the path resolves to its own
// config; from any other directory the read finds no file and fails.
const production = unstable_readConfig({ config: 'wrangler.jsonc' });

describe('kiloclaw-inbound-email wrangler.jsonc', () => {
  it('settles a queue batch without waiting for its waitUntil work', () => {
    expect(production.name).toBe('kiloclaw-inbound-email');
    expect(production.compatibility_flags).toEqual([
      'nodejs_compat',
      'queue_consumer_no_wait_for_wait_until',
    ]);
  });

  it('keeps the queue consumer and its retry policy', () => {
    expect(production.queues.consumers).toEqual([
      {
        queue: 'kiloclaw-inbound-email',
        max_batch_size: 1,
        max_batch_timeout: 5,
        max_retries: 5,
        dead_letter_queue: 'kiloclaw-inbound-email-dlq',
      },
    ]);
  });
});
