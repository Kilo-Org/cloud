import { enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import { MAX_EXA_USAGE_BYTES } from './publish-exa-usage';
import { describeTaggedUsageRuntime } from './tagged-usage-runtime.test-fixture';

describeTaggedUsageRuntime({
  label: 'Exa',
  slug: 'exa',
  path: '/exa-usage',
  writerPath: '/api/internal/exa-usage/record',
  kind: 'exa_usage',
  record: exaRecord,
  oversizedBody: () => ({ ...exaRecord, type: 'x'.repeat(MAX_EXA_USAGE_BYTES) }),
  rejectedBodies: [enkryptRecord, exaMessage],
  misroutedPaths: ['/usage', '/enkrypt-usage'],
  sensitiveValues: [
    exaRecord.userId,
    exaRecord.organizationId,
    exaRecord.occurredAt,
    exaRecord.featureId,
    exaRecord.type,
  ],
});
