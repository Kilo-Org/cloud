import { strict as assert } from 'node:assert';
import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { localDb, localPool } from '@/scripts/lib/local-database';
import { deleteUsageRows, mirrorInsertedUsage } from '@kilocode/db/microdollar-usage-v2';
import {
  microdollar_usage,
  microdollar_usage_metadata,
  organizations,
  organization_memberships,
  kilocode_users,
} from '@kilocode/db/schema';
import type { CoreUsage } from '@kilocode/web-shared/lib/ai-gateway/processUsage.types';
import { eq, sql } from 'drizzle-orm';
import { cliConfirm } from '@/scripts/lib/cli-confirm';

// Models and their approximate costs per 1K tokens (in microdollars)
const MODELS = [
  { name: 'claude-3-5-sonnet-20241022', inputCost: 3000, outputCost: 15000 },
  { name: 'claude-3-5-haiku-20241022', inputCost: 250, outputCost: 1250 },
  { name: 'gpt-4o', inputCost: 2500, outputCost: 10000 },
  { name: 'gpt-4o-mini', inputCost: 150, outputCost: 600 },
];

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function generateRandomUsage(
  userId: string,
  orgId: string,
  date: Date
): {
  core: CoreUsage;
  metadata: typeof microdollar_usage_metadata.$inferInsert;
} {
  const model = MODELS[randomInt(0, MODELS.length - 1)];
  const inputTokens = randomInt(100, 10000);
  const outputTokens = randomInt(50, 5000);
  const cacheWriteTokens = randomInt(0, 1000);
  const cacheHitTokens = randomInt(0, 2000);

  // Calculate cost based on model pricing
  const inputCost = Math.floor((inputTokens / 1000) * model.inputCost);
  const outputCost = Math.floor((outputTokens / 1000) * model.outputCost);
  const totalCost = inputCost + outputCost;

  const id = createUsageId();

  const core: CoreUsage = {
    id,
    kilo_user_id: userId,
    organization_id: orgId,
    cost: totalCost,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_write_tokens: cacheWriteTokens,
    cache_hit_tokens: cacheHitTokens,
    created_at: date.toISOString(),
    provider: 'anthropic',
    model: model.name,
    requested_model: model.name,
    has_error: false,
    inference_provider: 'anthropic',
    project_id: null,
  };

  // For seed data, we keep metadata minimal (no foreign key lookups)
  // In production, processUsage.ts uses CTEs to populate the lookup tables
  const metadata: typeof microdollar_usage_metadata.$inferInsert = {
    id,
  };

  return { core, metadata };
}

export async function run(...args: string[]) {
  try {
    await runBody(...args);
  } finally {
    // Close the dedicated local database pool on both success and error paths.
    await localPool.end();
  }
}

async function runBody(...args: string[]) {
  const [orgId] = args;
  assert(orgId, 'Organization ID is required');

  console.log(`Seeding fake usage data for organization: ${orgId}`);

  // 1. Verify organization exists
  const org = await localDb.query.organizations.findFirst({
    where: eq(organizations.id, orgId),
  });

  if (!org) {
    throw new Error(`Organization with ID ${orgId} not found`);
  }

  console.log(`Found organization: ${org.name}`);
  if (
    !(await cliConfirm(
      `This will seed fake usage data for organization ${org.name}. Are you sure?`
    ))
  ) {
    return;
  }

  // 2. Get all users in the organization
  const orgMembers = await localDb
    .select({
      userId: organization_memberships.kilo_user_id,
      userName: kilocode_users.google_user_name,
      userEmail: kilocode_users.google_user_email,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(eq(organization_memberships.organization_id, orgId));

  if (orgMembers.length === 0) {
    throw new Error(`No members found for organization ${orgId}`);
  }

  console.log(`Found ${orgMembers.length} members in organization`);
  orgMembers.forEach(member => {
    console.log(`  - ${member.userName} (${member.userEmail})`);
  });

  // 3. Generate random usage data for the past 30 days
  const records: ReturnType<typeof generateRandomUsage>[] = [];
  const today = new Date();
  let totalCost = 0;

  for (let dayOffset = 0; dayOffset < 30; dayOffset++) {
    const date = new Date(today);
    date.setDate(today.getDate() - dayOffset);
    date.setHours(randomInt(8, 18), randomInt(0, 59), randomInt(0, 59), 0);

    const rand = Math.random();

    // 35% chance of no usage on any given day (ensures at least 2 days/week with no usage)
    if (rand < 0.35) {
      continue;
    }

    // 25% chance of very low usage (only 5-20% of users active)
    // Combined with no usage days, ensures cohort doesn't use much at least twice a week
    let activeUserPercentage: number;
    if (rand < 0.6) {
      // Very low usage day
      activeUserPercentage = randomInt(5, 20);
    } else {
      // Normal usage day (30-80% of users active)
      activeUserPercentage = randomInt(30, 80);
    }

    const activeUserCount = Math.max(
      1,
      Math.floor((orgMembers.length * activeUserPercentage) / 100)
    );
    const activeUsers = orgMembers
      .sort(() => Math.random() - 0.5) // Shuffle array
      .slice(0, activeUserCount);

    // Generate usage records for active users only
    for (const member of activeUsers) {
      const recordsPerDay = randomInt(1, 10);

      for (let i = 0; i < recordsPerDay; i++) {
        const recordDate = new Date(date);
        recordDate.setMinutes(recordDate.getMinutes() + randomInt(0, 480)); // Spread throughout the day

        const record = generateRandomUsage(member.userId, orgId, recordDate);
        records.push(record);
        totalCost += record.core.cost;
      }
    }
  }

  console.log(
    `Generated ${records.length} usage records with total cost: ${totalCost} microdollars`
  );

  // 4. Update total_microdollars_acquired to cover the new usage plus some buffer
  const currentBalance = Number(org.total_microdollars_acquired) - Number(org.microdollars_used);
  const newBalance = Math.max(currentBalance, totalCost + 1000000); // Add 1M microdollars buffer ($1)

  const batchSize = 100;
  await localDb.transaction(async tx => {
    console.log(
      `Updating organization balance from ${currentBalance} to ${newBalance} microdollars`
    );
    await tx
      .update(organizations)
      .set({
        total_microdollars_acquired: sql`${organizations.microdollars_used} + ${newBalance}`,
        microdollars_balance: newBalance,
      })
      .where(eq(organizations.id, orgId));

    // 5. Replace existing usage in batches within the balance transaction.
    console.log('Deleting existing usage records for organization...');
    await deleteUsageRows(tx, eq(microdollar_usage.organization_id, orgId));

    console.log('Inserting usage records...');
    for (let i = 0; i < records.length; i += batchSize) {
      const batch = records.slice(i, i + batchSize);
      await tx.insert(microdollar_usage).values(batch.map(record => record.core));
      await tx.insert(microdollar_usage_metadata).values(batch.map(record => record.metadata));
      await mirrorInsertedUsage(
        tx,
        batch.map(record => record.core.id)
      );
      console.log(
        `Inserted usage batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(records.length / batchSize)}`
      );
    }
  });

  console.log(
    `✅ Successfully seeded ${records.length} usage records for organization ${org.name}`
  );
  console.log(`💰 Organization balance updated to ${newBalance} microdollars`);
  console.log(
    `📊 Total usage cost: ${totalCost} microdollars (${(totalCost / 1000000).toFixed(4)} USD)`
  );
}
