import {
  Imp19KmsBackfillArgsSchema,
  runImp19KmsBackfillBatch,
} from '@/lib/operator/imp19-kms-backfill';
import { createOperatorRouteHandler } from '@/lib/operator/operator-route';

export const maxDuration = 60;
export const preferredRegion = 'fra1';

/**
 * IMP-19 Phase 4 operator: paginated legacy RSA to Cloud KMS backfill (`action: 'backfill'`) and
 * strict real-unwrap verification (`action: 'verify'`) for Slack credentials in-process and for
 * the Git Token Service, Cloud Agent Next and KiloClaw tables through their STS-scoped Worker
 * endpoints. Returns integer counts and an opaque cursor only.
 */
export const POST = createOperatorRouteHandler({
  op: 'imp19-kms-backfill',
  allowApply: true,
  argsSchema: Imp19KmsBackfillArgsSchema,
  run: context => runImp19KmsBackfillBatch(context),
});
