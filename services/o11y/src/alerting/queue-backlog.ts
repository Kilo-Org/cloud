// Queue used for ingest.
export const MONITORED_QUEUE_ID = '965459cfc1a349c190bb813855a65b02';
export const MONITORED_QUEUE_NAME = 'session-ingest-processing';
export const MONITORED_QUEUE_RUNBOOK =
  'https://github.com/Kilo-Org/on-call/blob/main/runbooks/session-ingest-health-and-rollout.md';

export const QUEUE_BACKLOG_THRESHOLDS = {
  page: 50_000,
  ticket: 25_000,
} as const;

export type QueueBacklogMetrics = {
  queueId: string;
  queueName?: string;
  runbookUrl?: string;
  backlogCount: number;
  backlogBytes: number;
  oldestMessageTimestamp?: Date;
};
