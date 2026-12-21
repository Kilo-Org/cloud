import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaRecord } from './exa-usage.test-fixture';
import { MAX_ENKRYPT_USAGE_BATCH_BYTES } from './publish-enkrypt-usage';
import { describeTaggedUsageRuntime } from './tagged-usage-runtime.test-fixture';

describeTaggedUsageRuntime({
  label: 'Enkrypt',
  slug: 'enkrypt',
  path: '/enkrypt-usage',
  writerPath: '/api/internal/enkrypt-usage/record',
  kind: 'enkrypt_usage',
  record: enkryptRecord,
  oversizedBody: () => ({
    ...enkryptRecord,
    sessionId: 'x'.repeat(MAX_ENKRYPT_USAGE_BATCH_BYTES),
  }),
  rejectedBodies: [enkryptMessage, exaRecord],
  misroutedPaths: ['/usage', '/exa-usage'],
  sensitiveValues: [
    enkryptRecord.kiloUserId,
    enkryptRecord.sessionId,
    enkryptRecord.organizationId,
  ],
});
