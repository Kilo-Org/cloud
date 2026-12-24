import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  USAGE_INGEST_PRODUCER_BINDINGS,
  USAGE_INGEST_QUEUES,
  USAGE_INGEST_WORKER_NAME,
} from '@kilocode/worker-utils';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import {
  DEAD_LETTER_QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAMES,
  ENKRYPT_DEAD_LETTER_QUEUE_NAME,
} from './dead-letter-queue';
import { USAGE_QUEUE_NAME } from './usage-queue-backlog-query';

const servicesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const usageIngestConfigPath = join(servicesDir, 'usage-ingest', 'wrangler.jsonc');

describe('production dead-letter queue inventory', () => {
  it('watches every unconsumed production dead_letter_queue declared in services/*/wrangler.jsonc', () => {
    const declared = new Set<string>();
    const consumed = new Set<string>();
    for (const entry of readdirSync(servicesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const configPath = join(servicesDir, entry.name, 'wrangler.jsonc');
      if (!existsSync(configPath)) continue;
      const config = unstable_readConfig(
        { config: configPath, env: undefined },
        { hideWarnings: true }
      );
      for (const consumer of config.queues?.consumers ?? []) {
        if (consumer.queue) consumed.add(consumer.queue);
        if (consumer.dead_letter_queue) declared.add(consumer.dead_letter_queue);
      }
    }

    const unconsumed = [...declared].filter(name => !consumed.has(name));
    expect(new Set(DEAD_LETTER_QUEUE_NAMES).size).toBe(DEAD_LETTER_QUEUE_NAMES.length);
    expect(unconsumed.sort()).toEqual([...DEAD_LETTER_QUEUE_NAMES].sort());
  });

  it('keeps usage-ingest wrangler producers and consumers aligned with the canonical topology', () => {
    const config = unstable_readConfig(
      { config: usageIngestConfigPath, env: undefined },
      { hideWarnings: true }
    );
    const bindings = USAGE_INGEST_PRODUCER_BINDINGS;
    expect(config.name).toBe(USAGE_INGEST_WORKER_NAME);
    expect(config.queues?.producers).toEqual([
      { binding: bindings.main, queue: USAGE_INGEST_QUEUES.eu.source },
      { binding: bindings.mainDlq, queue: USAGE_INGEST_QUEUES.eu.dlq },
      { binding: bindings.hedge, queue: USAGE_INGEST_QUEUES.global.source },
      { binding: bindings.enkrypt, queue: USAGE_INGEST_QUEUES.enkrypt.source },
      { binding: bindings.enkryptDlq, queue: USAGE_INGEST_QUEUES.enkrypt.dlq },
    ]);
    expect(
      (config.queues?.consumers ?? []).map(({ queue, dead_letter_queue }) => [
        queue,
        dead_letter_queue,
      ])
    ).toEqual([
      [USAGE_INGEST_QUEUES.eu.source, USAGE_INGEST_QUEUES.eu.dlq],
      [USAGE_INGEST_QUEUES.global.source, USAGE_INGEST_QUEUES.global.dlq],
      [USAGE_INGEST_QUEUES.enkrypt.source, USAGE_INGEST_QUEUES.enkrypt.dlq],
    ]);
  });

  it('derives o11y usage alert targets from the canonical topology', () => {
    expect(USAGE_QUEUE_NAME).toBe(USAGE_INGEST_QUEUES.eu.source);
    expect(DEAD_LETTER_QUEUE_NAME).toBe(USAGE_INGEST_QUEUES.eu.dlq);
    expect(ENKRYPT_DEAD_LETTER_QUEUE_NAME).toBe(USAGE_INGEST_QUEUES.enkrypt.dlq);
    expect(DEAD_LETTER_QUEUE_NAMES).toEqual(
      expect.arrayContaining([
        USAGE_INGEST_QUEUES.eu.dlq,
        USAGE_INGEST_QUEUES.global.dlq,
        USAGE_INGEST_QUEUES.enkrypt.dlq,
      ])
    );
  });
});
