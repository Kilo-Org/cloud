/**
 * Canonical production usage-ingest queue topology.
 *
 * Wrangler bindings, o11y alerts, queue preparation, and tests all read these identities from
 * here. Update this module alongside services/usage-ingest/wrangler.jsonc during cutover or
 * routing rollback.
 */
export const USAGE_INGEST_WORKER_NAME = 'usage-ingest';

export const USAGE_INGEST_PRODUCER_BINDINGS = {
  main: 'USAGE_INGEST_QUEUE',
  mainDlq: 'USAGE_INGEST_DLQ',
  hedge: 'USAGE_INGEST_HEDGE_QUEUE',
  enkrypt: 'USAGE_INGEST_ENKRYPT_QUEUE',
  enkryptDlq: 'USAGE_INGEST_ENKRYPT_DLQ',
} as const;

export const USAGE_INGEST_QUEUES = {
  eu: {
    source: 'usage-ingest-processing-eu',
    dlq: 'usage-ingest-processing-dlq-eu',
  },
  global: {
    source: 'usage-ingest-processing',
    dlq: 'usage-ingest-processing-dlq',
  },
  enkrypt: {
    source: 'usage-ingest-enkrypt-eu',
    dlq: 'usage-ingest-enkrypt-dlq-eu',
  },
} as const;

/**
 * Shared pair selected by production wrangler.jsonc. For an EU-to-global routing rollback set
 * this to 'global' alongside wrangler.jsonc; keep the pair identities above distinct so the
 * obsolete pair remains identifiable for validation and consumer detachment.
 */
export const USAGE_INGEST_SELECTED_PAIR: 'eu' | 'global' = 'eu';

/** The selected production shared pair's source and DLQ. */
export const USAGE_INGEST_SELECTED_QUEUES = USAGE_INGEST_QUEUES[USAGE_INGEST_SELECTED_PAIR];
