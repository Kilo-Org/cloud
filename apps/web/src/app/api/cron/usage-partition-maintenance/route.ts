import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  provisionComputeUsageChargePartitions,
  provisionEnkryptUsagePartitions,
  provisionExaUsageLogPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';

/**
 * Usage Ledger Partition Maintenance
 *
 * Run monthly. Creates the next two months' partitions (idempotent).
 * Old partitions are retained indefinitely because balance recomputation
 * depends on the full history of each usage ledger.
 */
export function GET(request: Request) {
  return runWebCron(
    request,
    'usage-partition-maintenance',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!isCronAuthorizationValid(authHeader, cronSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const [
    { created: exaCreated, errors: exaErrors },
    { created: chargeCreated, errors: chargeErrors },
    { created: enkryptCreated, errors: enkryptErrors },
    { created: usageHourlyCreated, errors: usageHourlyErrors },
  ] = await Promise.all([
    provisionExaUsageLogPartitions(db),
    provisionComputeUsageChargePartitions(db),
    provisionEnkryptUsagePartitions(db),
    provisionUsageHourlyPartitions(db),
  ]);
  const created = [...exaCreated, ...chargeCreated, ...enkryptCreated, ...usageHourlyCreated];
  const partitionErrors = [...exaErrors, ...chargeErrors, ...enkryptErrors, ...usageHourlyErrors];
  const errors: string[] = [];

  for (const { name, error } of partitionErrors) {
    const msg = `Failed to create partition ${name}: ${error instanceof Error ? error.message : String(error)}`;
    console.error(`[usage-partition-maintenance] ${msg}`);
    captureException(error, { tags: { source: 'usage-partition-maintenance', partition: name } });
    errors.push(msg);
  }

  console.log(
    `[usage-partition-maintenance] created=[${created.join(', ')}] errors=${errors.length}`
  );

  const success = errors.length === 0;
  return NextResponse.json({ success, created, errors }, { status: success ? 200 : 500 });
}
