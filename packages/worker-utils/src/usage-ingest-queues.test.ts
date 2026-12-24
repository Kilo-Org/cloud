import { describe, expect, it } from 'vitest';
import {
  USAGE_INGEST_PRODUCER_BINDINGS,
  USAGE_INGEST_QUEUES,
  USAGE_INGEST_SELECTED_PAIR,
  USAGE_INGEST_SELECTED_QUEUES,
  USAGE_INGEST_WORKER_NAME,
} from './index';

describe('usage-ingest queue topology', () => {
  it('exports unique producer bindings and queue names', () => {
    const bindings = Object.values(USAGE_INGEST_PRODUCER_BINDINGS);
    expect(new Set(bindings).size).toBe(bindings.length);

    const names = Object.values(USAGE_INGEST_QUEUES).flatMap(({ source, dlq }) => [source, dlq]);
    expect(new Set(names).size).toBe(names.length);
  });

  it('identifies the production worker and keeps EU, global, and tagged pairs distinct', () => {
    expect(USAGE_INGEST_WORKER_NAME).toBe('usage-ingest');
    expect(USAGE_INGEST_QUEUES.eu).not.toEqual(USAGE_INGEST_QUEUES.global);
    expect(USAGE_INGEST_QUEUES.enkrypt).not.toEqual(USAGE_INGEST_QUEUES.eu);
    expect(USAGE_INGEST_QUEUES.enkrypt).not.toEqual(USAGE_INGEST_QUEUES.global);
  });

  it('tracks the selected shared pair independently from the pair identities', () => {
    expect(['eu', 'global']).toContain(USAGE_INGEST_SELECTED_PAIR);
    expect(USAGE_INGEST_SELECTED_QUEUES).toBe(USAGE_INGEST_QUEUES[USAGE_INGEST_SELECTED_PAIR]);
    expect(USAGE_INGEST_SELECTED_QUEUES).not.toBe(USAGE_INGEST_QUEUES.enkrypt);
  });
});
