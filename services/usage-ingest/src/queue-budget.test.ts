import { fileURLToPath } from 'node:url';
import {
  USAGE_INGEST_QUEUE_BINDINGS,
  USAGE_INGEST_SELECTED_QUEUE,
  USAGE_QUEUE_TOPOLOGY,
} from '@kilocode/worker-utils';
import { expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { QUEUE_MAX_RETRIES } from './retry-policy';

const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);
const { global: globalQueue, tagged } = USAGE_QUEUE_TOPOLOGY.queues;
const bindings = USAGE_INGEST_QUEUE_BINDINGS;

it('bounds production EU processing to 450 direct Frankfurt writer calls, 475 with the hedge consumer and 525 with the tagged consumer', () => {
  const production = unstable_readConfig({ config });
  expect(production.name).toBe(USAGE_QUEUE_TOPOLOGY.worker);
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
    { binding: bindings.mainQueue, queue: USAGE_INGEST_SELECTED_QUEUE.source },
    { binding: bindings.mainDlq, queue: USAGE_INGEST_SELECTED_QUEUE.deadLetterQueue },
    { binding: bindings.hedgeQueue, queue: globalQueue.source },
    { binding: bindings.taggedQueue, queue: tagged.source },
    { binding: bindings.taggedDlq, queue: tagged.deadLetterQueue },
  ]);
  expect(production.vars.USAGE_WRITER_URL).toBe('https://app.kilo.ai/api/internal/usage/record');
  // Successful flags retired into source: production always runs two slots, hedges LLM publishes
  // at 100% after 1000 ms, and runs the STS canary.
  for (const name of [
    'USAGE_INGEST_PARALLELISM',
    'USAGE_INGEST_HEDGE_MODE',
    'USAGE_INGEST_HEDGE_DELAY_MS',
    'USAGE_INGEST_HEDGE_PERCENT',
    'STS_CANARY_ENABLED',
  ])
    expect(production.vars).not.toHaveProperty(name);
  // Source-owned: production sends Enkrypt and Exa fallback usage to the dedicated tagged queue,
  // with no cutover selector left to remove.
  expect(production.vars).not.toHaveProperty('USAGE_INGEST_DEDICATED_TAGGED_QUEUE_ENABLED');
  expect(production.vars).not.toHaveProperty('USAGE_INGEST_DIAGNOSTICS');
  expect(production.vars.USAGE_WRITER_SECRET).toBeUndefined();
  expect(production.queues.consumers).toEqual([
    {
      queue: USAGE_INGEST_SELECTED_QUEUE.source,
      max_batch_size: 6,
      max_batch_timeout: 0,
      max_concurrency: 225,
      max_retries: QUEUE_MAX_RETRIES,
      retry_delay: 60,
      dead_letter_queue: USAGE_INGEST_SELECTED_QUEUE.deadLetterQueue,
    },
    {
      queue: globalQueue.source,
      max_batch_size: 1,
      max_batch_timeout: 0,
      max_concurrency: 25,
      max_retries: QUEUE_MAX_RETRIES,
      retry_delay: 60,
      dead_letter_queue: globalQueue.deadLetterQueue,
    },
    {
      queue: tagged.source,
      max_batch_size: 1,
      max_batch_timeout: 0,
      max_concurrency: 50,
      max_retries: QUEUE_MAX_RETRIES,
      retry_delay: 60,
      dead_letter_queue: tagged.deadLetterQueue,
    },
  ]);
  const [main, hedge, enkrypt] = production.queues.consumers ?? [];
  if (
    typeof main?.max_concurrency !== 'number' ||
    typeof hedge?.max_concurrency !== 'number' ||
    typeof enkrypt?.max_concurrency !== 'number'
  )
    throw new Error('Missing production queue cap');
  const parallelism = 2;
  expect(main.max_concurrency * parallelism).toBe(450);
  expect(main.max_concurrency * parallelism + hedge.max_concurrency).toBe(475);
  // Single-message batches: the tagged consumer adds at most one writer call per invocation.
  expect(main.max_concurrency * parallelism + hedge.max_concurrency + enkrypt.max_concurrency).toBe(
    525
  );
});
