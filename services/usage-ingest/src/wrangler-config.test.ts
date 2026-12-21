import { fileURLToPath } from 'node:url';
import {
  USAGE_INGEST_HEDGE_QUEUE_DLQ_NAME,
  USAGE_INGEST_HEDGE_QUEUE_NAME,
  USAGE_INGEST_MAIN_QUEUE_DLQ_NAME,
  USAGE_INGEST_MAIN_QUEUE_NAME,
  USAGE_INGEST_TAGGED_QUEUE_DLQ_NAME,
  USAGE_INGEST_TAGGED_QUEUE_NAME,
  USAGE_INGEST_WORKER_NAME,
} from '@kilocode/worker-utils';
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
    expect(production.logpush).toBe(true);
    expect(production.observability).toEqual({
      enabled: true,
      logs: { enabled: true, invocation_logs: false },
      traces: { enabled: false },
    });
  });

  it('refuses an undeclared staging environment instead of rendering production', () => {
    expect(() => unstable_readConfig({ config, env: 'staging' })).toThrow(
      'No environment found in configuration with name "staging".'
    );
  });

  it('declares the canonical production queue topology and hedge shape', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe(USAGE_INGEST_WORKER_NAME);
    expect(production.queues?.producers).toEqual([
      { binding: 'USAGE_INGEST_QUEUE', queue: USAGE_INGEST_MAIN_QUEUE_NAME },
      { binding: 'USAGE_INGEST_DLQ', queue: USAGE_INGEST_MAIN_QUEUE_DLQ_NAME },
      { binding: 'USAGE_INGEST_HEDGE_QUEUE', queue: USAGE_INGEST_HEDGE_QUEUE_NAME },
      { binding: 'USAGE_INGEST_ENKRYPT_QUEUE', queue: USAGE_INGEST_TAGGED_QUEUE_NAME },
      { binding: 'USAGE_INGEST_ENKRYPT_DLQ', queue: USAGE_INGEST_TAGGED_QUEUE_DLQ_NAME },
    ]);
    expect(
      production.queues?.consumers?.map(consumer => [consumer.queue, consumer.dead_letter_queue])
    ).toEqual([
      [USAGE_INGEST_MAIN_QUEUE_NAME, USAGE_INGEST_MAIN_QUEUE_DLQ_NAME],
      [USAGE_INGEST_HEDGE_QUEUE_NAME, USAGE_INGEST_HEDGE_QUEUE_DLQ_NAME],
      [USAGE_INGEST_TAGGED_QUEUE_NAME, USAGE_INGEST_TAGGED_QUEUE_DLQ_NAME],
    ]);
  });
});
