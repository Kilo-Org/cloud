import rawTopology from './usage-queue-topology.json';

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
// preparation, and o11y alerting. Change this file and the Worker config together.
export const USAGE_QUEUE_TOPOLOGY = rawTopology as unknown as UsageQueueTopology;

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
