import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

it('bounds production EU processing to 450 direct Frankfurt writer calls, 475 with the hedge consumer and 525 with the tagged consumer', () => {
  const production = unstable_readConfig({ config });
  // The queue writer reuses the canary's STS binding; it still makes one writer call per delivery.
  expect(production.services).toEqual([
    {
      binding: 'STS',
      service: 'sts',
      entrypoint: 'SecretsBroker',
      props: { caller: 'usage-ingest' },
    },
  ]);
  expect(production.queues.producers).toEqual([
    { binding: 'USAGE_INGEST_QUEUE', queue: 'usage-ingest-processing-eu' },
    { binding: 'USAGE_INGEST_DLQ', queue: 'usage-ingest-processing-dlq-eu' },
    { binding: 'USAGE_INGEST_HEDGE_QUEUE', queue: 'usage-ingest-processing' },
    { binding: 'USAGE_INGEST_ENKRYPT_QUEUE', queue: 'usage-ingest-enkrypt-eu' },
    { binding: 'USAGE_INGEST_ENKRYPT_DLQ', queue: 'usage-ingest-enkrypt-dlq-eu' },
  ]);
  expect(production.vars.USAGE_WRITER_URL).toBe('https://app.kilo.ai/api/internal/usage/record');
  expect(production.vars.USAGE_INGEST_PARALLELISM).toBe('2');
  expect(production.vars.USAGE_INGEST_HEDGE_MODE).toBe('on');
  expect(production.vars.USAGE_INGEST_HEDGE_DELAY_MS).toBe('1000');
  expect(production.vars.USAGE_INGEST_HEDGE_PERCENT).toBe('100');
  // Source-owned: production sends Enkrypt and Exa fallback usage to the dedicated tagged queue,
  // with no cutover selector left to remove.
  expect(production.vars).not.toHaveProperty('USAGE_INGEST_DEDICATED_TAGGED_QUEUE_ENABLED');
  expect(production.vars).not.toHaveProperty('USAGE_INGEST_DIAGNOSTICS');
  expect(production.vars.USAGE_WRITER_SECRET).toBeUndefined();
  expect(production.queues.consumers).toEqual([
    {
      queue: 'usage-ingest-processing-eu',
      max_batch_size: 6,
      max_batch_timeout: 0,
      max_concurrency: 225,
      max_retries: 20,
      retry_delay: 60,
      dead_letter_queue: 'usage-ingest-processing-dlq-eu',
    },
    {
      queue: 'usage-ingest-processing',
      max_batch_size: 1,
      max_batch_timeout: 0,
      max_concurrency: 25,
      max_retries: 20,
      retry_delay: 60,
      dead_letter_queue: 'usage-ingest-processing-dlq',
    },
    {
      queue: 'usage-ingest-enkrypt-eu',
      max_batch_size: 1,
      max_batch_timeout: 0,
      max_concurrency: 50,
      max_retries: 20,
      retry_delay: 60,
      dead_letter_queue: 'usage-ingest-enkrypt-dlq-eu',
    },
  ]);
  const [main, hedge, enkrypt] = production.queues.consumers ?? [];
  if (
    typeof main?.max_concurrency !== 'number' ||
    typeof hedge?.max_concurrency !== 'number' ||
    typeof enkrypt?.max_concurrency !== 'number'
  )
    throw new Error('Missing production queue cap');
  const parallelism = Number(production.vars.USAGE_INGEST_PARALLELISM);
  expect(main.max_concurrency * parallelism).toBe(450);
  expect(main.max_concurrency * parallelism + hedge.max_concurrency).toBe(475);
  // Single-message batches: the tagged consumer adds at most one writer call per invocation.
  expect(main.max_concurrency * parallelism + hedge.max_concurrency + enkrypt.max_concurrency).toBe(
    525
  );
});

it('keeps staging on one EU queue, the hedge queue and the tagged queue (cap 10) with at most 435 concurrent writer calls', () => {
  const staging = unstable_readConfig({ config, env: 'staging' });
  expect(staging.services).toEqual([
    {
      binding: 'STS',
      service: 'sts-staging',
      entrypoint: 'SecretsBroker',
      props: { caller: 'usage-ingest' },
    },
  ]);
  expect(staging.vars.USAGE_WRITER_URL).toBe(
    'https://staging-app.kilo.ai/api/internal/usage/record'
  );
  expect(staging.queues.producers).toEqual([
    { binding: 'USAGE_INGEST_QUEUE', queue: 'usage-ingest-processing-staging-eu' },
    { binding: 'USAGE_INGEST_DLQ', queue: 'usage-ingest-processing-dlq-staging-eu' },
    { binding: 'USAGE_INGEST_HEDGE_QUEUE', queue: 'usage-ingest-processing-staging' },
    { binding: 'USAGE_INGEST_ENKRYPT_QUEUE', queue: 'usage-ingest-enkrypt-staging-eu' },
    { binding: 'USAGE_INGEST_ENKRYPT_DLQ', queue: 'usage-ingest-enkrypt-dlq-staging-eu' },
  ]);
  expect(staging.vars.USAGE_INGEST_PARALLELISM).toBe('2');
  expect(staging.vars.USAGE_INGEST_HEDGE_MODE).toBe('on');
  expect(staging.vars.USAGE_INGEST_HEDGE_DELAY_MS).toBe('1000');
  expect(staging.vars.USAGE_INGEST_HEDGE_PERCENT).toBe('100');
  // Source-owned: staging sends Enkrypt and Exa fallback usage to the dedicated tagged queue,
  // with no cutover selector left to remove.
  expect(staging.vars).not.toHaveProperty('USAGE_INGEST_DEDICATED_TAGGED_QUEUE_ENABLED');
  expect(staging.vars).not.toHaveProperty('USAGE_INGEST_DIAGNOSTICS');
  expect(staging.queues.consumers).toMatchObject([
    {
      queue: 'usage-ingest-processing-staging-eu',
      dead_letter_queue: 'usage-ingest-processing-dlq-staging-eu',
      max_concurrency: 200,
    },
    {
      queue: 'usage-ingest-processing-staging',
      dead_letter_queue: 'usage-ingest-processing-dlq-staging',
      max_concurrency: 25,
    },
    {
      queue: 'usage-ingest-enkrypt-staging-eu',
      dead_letter_queue: 'usage-ingest-enkrypt-dlq-staging-eu',
      max_concurrency: 10,
    },
  ]);
  expect(staging.queues.consumers).toHaveLength(3);
  let writerBudget = 0;
  for (const consumer of staging.queues.consumers ?? []) {
    // Keep the deployed queue policy explicit; the parallelism flag does not change batching.
    expect(consumer.max_batch_size).toBe(
      consumer.queue === 'usage-ingest-processing-staging-eu' ? 2 : 1
    );
    expect(consumer.max_batch_timeout).toBe(0);
    expect(consumer.max_retries).toBe(20);
    expect(consumer.retry_delay).toBe(60);
    expect(Number.isInteger(consumer.max_concurrency)).toBe(true);
    if (typeof consumer.max_concurrency !== 'number' || typeof consumer.max_batch_size !== 'number')
      throw new Error('Missing queue cap or batch size');
    writerBudget += consumer.max_concurrency * Math.min(2, consumer.max_batch_size);
  }
  expect(writerBudget).toBe(435);
});
