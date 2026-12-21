export const USAGE_QUEUE_TOPOLOGY = {
  workerName: 'usage-ingest',
  queues: {
    processing: {
      eu: { source: 'usage-ingest-processing-eu', deadLetter: 'usage-ingest-processing-dlq-eu' },
      global: { source: 'usage-ingest-processing', deadLetter: 'usage-ingest-processing-dlq' },
    },
    tagged: {
      eu: { source: 'usage-ingest-enkrypt-eu', deadLetter: 'usage-ingest-enkrypt-dlq-eu' },
    },
  },
  production: {
    processing: 'eu',
    hedge: 'global',
    tagged: 'eu',
  },
};
