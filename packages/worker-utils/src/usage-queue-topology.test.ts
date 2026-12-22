import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  USAGE_INGEST_DLQ_NAME,
  USAGE_INGEST_HEDGE_DLQ_NAME,
  USAGE_INGEST_HEDGE_QUEUE_NAME,
  USAGE_INGEST_QUEUE_NAME,
  USAGE_INGEST_TAGGED_DLQ_NAME,
  USAGE_INGEST_TAGGED_QUEUE_NAME,
  USAGE_INGEST_WATCHED_DLQ_NAMES,
  USAGE_QUEUE_TOPOLOGY,
} from './usage-queue-topology';

describe('USAGE_QUEUE_TOPOLOGY', () => {
  it('stays in parity with the queue preparation script topology', () => {
    const prepared = JSON.parse(
      readFileSync(new URL('./usage-queue-topology.json', import.meta.url), 'utf8')
    );
    expect(USAGE_QUEUE_TOPOLOGY).toEqual(prepared);
  });

  it('derives the selected, hedge, tagged, and watched queue names from the topology', () => {
    const selected = USAGE_QUEUE_TOPOLOGY.queues[USAGE_QUEUE_TOPOLOGY.selection];
    expect(USAGE_INGEST_QUEUE_NAME).toBe(selected.source);
    expect(USAGE_INGEST_DLQ_NAME).toBe(selected.deadLetterQueue);
    expect(USAGE_INGEST_HEDGE_QUEUE_NAME).toBe(USAGE_QUEUE_TOPOLOGY.queues.global.source);
    expect(USAGE_INGEST_HEDGE_DLQ_NAME).toBe(USAGE_QUEUE_TOPOLOGY.queues.global.deadLetterQueue);
    expect(USAGE_INGEST_TAGGED_QUEUE_NAME).toBe(USAGE_QUEUE_TOPOLOGY.queues.tagged.source);
    expect(USAGE_INGEST_TAGGED_DLQ_NAME).toBe(USAGE_QUEUE_TOPOLOGY.queues.tagged.deadLetterQueue);
    expect(USAGE_INGEST_WATCHED_DLQ_NAMES).toEqual([
      ...new Set([
        selected.deadLetterQueue,
        USAGE_QUEUE_TOPOLOGY.queues.tagged.deadLetterQueue,
        USAGE_QUEUE_TOPOLOGY.queues.global.deadLetterQueue,
      ]),
    ]);
  });
});
