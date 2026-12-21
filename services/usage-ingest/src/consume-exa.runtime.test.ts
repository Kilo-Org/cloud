import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import { describeTaggedConsumerRuntime } from './tagged-consumer.test-fixture';
import { usage, wireUsage } from './usage.test-fixture';

describeTaggedConsumerRuntime({
  slug: 'exa',
  label: 'Exa',
  kind: 'exa_usage',
  targetPath: '/api/internal/exa-usage/record',
  record: exaRecord,
  message: exaMessage,
  admissionReason: 'queue_limit',
  rejectedBodies: [
    { ...exaMessage, v: 2 },
    { ...exaMessage, record: { ...exaRecord, id: 'not-a-uuid' } },
    { ...exaMessage, record: enkryptRecord },
  ],
  mixedBodies: [usage, enkryptMessage, exaMessage],
  mixedAcks: ['queue-0', 'queue-1', 'queue-2'],
  mixedCalls: [
    { path: '/api/internal/enkrypt-usage/record', body: enkryptRecord, source: 'queue' },
    { path: '/api/internal/exa-usage/record', body: exaRecord, source: 'queue' },
    { path: '/api/internal/usage/record', body: wireUsage, source: 'queue' },
  ],
  sensitiveValues: [
    exaRecord.userId,
    exaRecord.organizationId,
    exaRecord.occurredAt,
    exaRecord.featureId,
    exaRecord.type,
  ],
});
