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

export const USAGE_QUEUE_TOPOLOGY: UsageQueueTopology;
