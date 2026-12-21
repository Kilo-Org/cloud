import rawTopology from './usage-queue-topology.json';

export interface UsageQueuePair {
  readonly source: string;
  readonly deadLetter: string;
}

export interface UsageQueueTopology {
  readonly workerName: string;
  readonly queues: {
    readonly processing: {
      readonly eu: UsageQueuePair;
      readonly global: UsageQueuePair;
    };
    readonly tagged: {
      readonly eu: UsageQueuePair;
    };
  };
  readonly production: {
    readonly processing: 'eu' | 'global';
    readonly hedge: 'eu' | 'global';
    readonly tagged: 'eu';
  };
}

export const USAGE_QUEUE_TOPOLOGY = rawTopology as UsageQueueTopology;

export const USAGE_INGEST_WORKER_NAME = USAGE_QUEUE_TOPOLOGY.workerName;

export const USAGE_INGEST_PROCESSING_QUEUE_PAIRS = USAGE_QUEUE_TOPOLOGY.queues.processing;
export const USAGE_INGEST_TAGGED_QUEUE_PAIRS = USAGE_QUEUE_TOPOLOGY.queues.tagged;

export const USAGE_INGEST_PRODUCTION_PROCESSING_PAIR =
  USAGE_INGEST_PROCESSING_QUEUE_PAIRS[USAGE_QUEUE_TOPOLOGY.production.processing];
export const USAGE_INGEST_PRODUCTION_HEDGE_PAIR =
  USAGE_INGEST_PROCESSING_QUEUE_PAIRS[USAGE_QUEUE_TOPOLOGY.production.hedge];
export const USAGE_INGEST_PRODUCTION_TAGGED_PAIR =
  USAGE_INGEST_TAGGED_QUEUE_PAIRS[USAGE_QUEUE_TOPOLOGY.production.tagged];

export const USAGE_INGEST_MAIN_QUEUE_NAME = USAGE_INGEST_PRODUCTION_PROCESSING_PAIR.source;
export const USAGE_INGEST_MAIN_QUEUE_DLQ_NAME = USAGE_INGEST_PRODUCTION_PROCESSING_PAIR.deadLetter;
export const USAGE_INGEST_HEDGE_QUEUE_NAME = USAGE_INGEST_PRODUCTION_HEDGE_PAIR.source;
export const USAGE_INGEST_HEDGE_QUEUE_DLQ_NAME = USAGE_INGEST_PRODUCTION_HEDGE_PAIR.deadLetter;
export const USAGE_INGEST_TAGGED_QUEUE_NAME = USAGE_INGEST_PRODUCTION_TAGGED_PAIR.source;
export const USAGE_INGEST_TAGGED_QUEUE_DLQ_NAME = USAGE_INGEST_PRODUCTION_TAGGED_PAIR.deadLetter;
