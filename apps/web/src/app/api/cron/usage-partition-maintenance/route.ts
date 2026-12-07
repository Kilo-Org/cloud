import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  provisionComputeUsageChargePartitions,
  provisionEnkryptUsagePartitions,
  provisionExaUsageLogPartitions,
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';

/**
 * Usage Ledger Partition Maintenance
 *
 * Run monthly. Creates the next two months' partitions (idempotent).
 * Old partitions are retained indefinitely because balance recomputation
 * depends on the full history of each usage ledger.
 */
export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  const authHeader = request.headers.get('authorization');
  if (!isCronAuthorizationValid(authHeader, cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [
    { created: exaCreated, errors: exaErrors },
    { created: chargeCreated, errors: chargeErrors },
    { created: enkryptCreated, errors: enkryptErrors },
    { created: usageHourlyCreated, errors: usageHourlyErrors },
    { created: usageDailyCreated, errors: usageDailyErrors },
  ] = await Promise.all([
    provisionExaUsageLogPartitions(db),
    provisionComputeUsageChargePartitions(db),
    provisionEnkryptUsagePartitions(db),
    provisionUsageHourlyPartitions(db),
    provisionUsageDailyPartitions(db),
  ]);
  const created = [
    ...exaCreated,
    ...chargeCreated,
    ...enkryptCreated,
    ...usageHourlyCreated,
    ...usageDailyCreated,
  ];
  const partitionErrors = [
    ...exaErrors,
    ...chargeErrors,
    ...enkryptErrors,
    ...usageHourlyErrors,
    ...usageDailyErrors,
  ];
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

  return NextResponse.json({
    success: errors.length === 0,
    created,
    errors,
  });
}
