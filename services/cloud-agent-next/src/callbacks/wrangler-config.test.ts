import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
import { CALLBACK_DELIVERY_MAX_ATTEMPTS } from './delivery.js';

type QueueConsumer = {
  queue: string;
  max_retries?: number;
  dead_letter_queue?: string;
};
type WranglerConfig = {
  queues?: { consumers?: QueueConsumer[] };
  env?: { dev?: WranglerConfig };
};

const config = parse(
  readFileSync(fileURLToPath(new URL('../../wrangler.jsonc', import.meta.url).href), 'utf8')
) as WranglerConfig;

describe('callback queue dead-letter configuration', () => {
  it.each([
    {
      name: 'default',
      source: config,
      queue: 'cloud-agent-next-callback-queue',
      deadLetterQueue: 'cloud-agent-next-callback-queue-dlq',
    },
    {
      name: 'dev',
      source: config.env?.dev,
      queue: 'cloud-agent-next-callback-queue-dev',
      deadLetterQueue: 'cloud-agent-next-callback-queue-dlq-dev',
    },
  ])('$name keeps an exhausted retryable delivery', ({ source, queue, deadLetterQueue }) => {
    const consumers = (source?.queues?.consumers ?? []).filter(
      consumer => consumer.queue === queue
    );

    expect(consumers).toEqual([
      expect.objectContaining({
        max_retries: CALLBACK_DELIVERY_MAX_ATTEMPTS - 1,
        dead_letter_queue: deadLetterQueue,
      }),
    ]);
  });
});
