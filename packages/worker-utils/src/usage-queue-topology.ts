export type UsageQueuePair = {
  readonly source: string;
  readonly deadLetterQueue: string;
};

export type UsageQueueSelection = 'eu' | 'global';

export type UsageQueueTopology = {
  readonly worker: string;
  readonly selection: UsageQueueSelection;
  readonly bindings: {
    readonly mainQueue: string;
    readonly mainDlq: string;
    readonly hedgeQueue: string;
    readonly taggedQueue: string;
    readonly taggedDlq: string;
  };
  readonly queues: {
    readonly eu: UsageQueuePair;
    readonly global: UsageQueuePair;
    readonly tagged: UsageQueuePair;
  };
};

// Canonical production identities for services/usage-ingest/wrangler.jsonc, queue
// preparation, and o11y alerting. Keep in sync with usage-queue-topology.json
// (read by the queue preparation script) and the Worker config; the parity test in
// usage-queue-topology.test.ts guards the JSON copy against drift.
export const USAGE_QUEUE_TOPOLOGY: UsageQueueTopology = {
  worker: 'usage-ingest',
  selection: 'eu',
  bindings: {
    mainQueue: 'USAGE_INGEST_QUEUE',
    mainDlq: 'USAGE_INGEST_DLQ',
    hedgeQueue: 'USAGE_INGEST_HEDGE_QUEUE',
    taggedQueue: 'USAGE_INGEST_ENKRYPT_QUEUE',
    taggedDlq: 'USAGE_INGEST_ENKRYPT_DLQ',
  },
  queues: {
    eu: {
      source: 'usage-ingest-processing-eu',
      deadLetterQueue: 'usage-ingest-processing-dlq-eu',
    },
    global: {
      source: 'usage-ingest-processing',
      deadLetterQueue: 'usage-ingest-processing-dlq',
    },
    tagged: {
      source: 'usage-ingest-enkrypt-eu',
      deadLetterQueue: 'usage-ingest-enkrypt-dlq-eu',
    },
  },
};

export const USAGE_INGEST_QUEUE_BINDINGS = USAGE_QUEUE_TOPOLOGY.bindings;
export const USAGE_INGEST_SELECTED_QUEUE =
  USAGE_QUEUE_TOPOLOGY.queues[USAGE_QUEUE_TOPOLOGY.selection];
export const USAGE_INGEST_QUEUE_NAME = USAGE_INGEST_SELECTED_QUEUE.source;
export const USAGE_INGEST_DLQ_NAME = USAGE_INGEST_SELECTED_QUEUE.deadLetterQueue;
export const USAGE_INGEST_HEDGE_QUEUE_NAME = USAGE_QUEUE_TOPOLOGY.queues.global.source;
export const USAGE_INGEST_HEDGE_DLQ_NAME = USAGE_QUEUE_TOPOLOGY.queues.global.deadLetterQueue;
export const USAGE_INGEST_TAGGED_QUEUE_NAME = USAGE_QUEUE_TOPOLOGY.queues.tagged.source;
export const USAGE_INGEST_TAGGED_DLQ_NAME = USAGE_QUEUE_TOPOLOGY.queues.tagged.deadLetterQueue;

// Every unconsumed production usage-ingest DLQ that o11y must watch. The selected and hedge
// pairs name the same DLQ in the global rollback shape, so dedupe the watched inventory.
export const USAGE_INGEST_WATCHED_DLQ_NAMES: readonly string[] = [
  ...new Set([USAGE_INGEST_DLQ_NAME, USAGE_INGEST_TAGGED_DLQ_NAME, USAGE_INGEST_HEDGE_DLQ_NAME]),
];
