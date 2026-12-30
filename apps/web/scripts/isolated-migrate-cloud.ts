import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import {
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '../src/lib/usage-partitions';
import { provisionWebhookEventPartitions } from '../src/lib/integrations/db/webhook-event-partitions';

async function main(): Promise<void> {
  const connectionString = process.env.POSTGRES_URL;
  if (connectionString === undefined || connectionString === '') {
    throw new Error('POSTGRES_URL is required for isolated Cloud migrations');
  }

  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: '../../packages/db/src/migrations' });
    const partitionDb = db as unknown as Parameters<typeof provisionUsageHourlyPartitions>[0];
    const hourly = await provisionUsageHourlyPartitions(partitionDb);
    if (hourly.errors.length > 0) {
      throw new Error(
        `Failed to provision hourly usage partitions: ${JSON.stringify(hourly.errors)}`
      );
    }
    const daily = await provisionUsageDailyPartitions(partitionDb);
    if (daily.errors.length > 0) {
      throw new Error(
        `Failed to provision daily usage partitions: ${JSON.stringify(daily.errors)}`
      );
    }
    const webhook = await provisionWebhookEventPartitions(
      partitionDb as unknown as Parameters<typeof provisionWebhookEventPartitions>[0]
    );
    if (webhook.errors.length > 0) {
      throw new Error(`Failed to provision webhook partitions: ${JSON.stringify(webhook.errors)}`);
    }
  } finally {
    await client.end();
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
