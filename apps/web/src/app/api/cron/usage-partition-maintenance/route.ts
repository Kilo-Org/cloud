import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  provisionAutoRoutingSessionHourlyPartitions,
  provisionComputeUsageChargePartitions,
  provisionEnkryptUsagePartitions,
  provisionExaUsageLogPartitions,
  provisionManualRequestLabelPartitions,
  provisionMicrodollarUsagePartitions,
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';

/**
 * Usage Ledger Partition Maintenance
 *
 * Creates the current and next two months of ledger and manual label partitions.
 * This job only provisions partitions. Balance recomputation needs the full ledger history.
 */
export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const [
    { created: exaCreated, errors: exaErrors },
    { created: chargeCreated, errors: chargeErrors },
    { created: enkryptCreated, errors: enkryptErrors },
    { created: microdollarCreated, errors: microdollarErrors },
    { created: manualLabelCreated, errors: manualLabelErrors },
    { created: usageHourlyCreated, errors: usageHourlyErrors },
    { created: usageDailyCreated, errors: usageDailyErrors },
    { created: sessionHourlyCreated, errors: sessionHourlyErrors },
  ] = await Promise.all([
    provisionExaUsageLogPartitions(db),
    provisionComputeUsageChargePartitions(db),
    provisionEnkryptUsagePartitions(db),
    provisionMicrodollarUsagePartitions(db),
    provisionManualRequestLabelPartitions(db),
    provisionUsageHourlyPartitions(db),
    provisionUsageDailyPartitions(db),
    provisionAutoRoutingSessionHourlyPartitions(db),
  ]);
  const created = [
    ...exaCreated,
    ...chargeCreated,
    ...enkryptCreated,
    ...microdollarCreated,
    ...manualLabelCreated,
    ...usageHourlyCreated,
    ...usageDailyCreated,
    ...sessionHourlyCreated,
  ];
  const partitionErrors = [
    ...exaErrors,
    ...chargeErrors,
    ...enkryptErrors,
    ...microdollarErrors,
    ...manualLabelErrors,
    ...usageHourlyErrors,
    ...usageDailyErrors,
    ...sessionHourlyErrors,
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

  return NextResponse.json(
    {
      success: errors.length === 0,
      created,
      errors,
    },
    { status: errors.length === 0 ? 200 : 500 }
  );
}
