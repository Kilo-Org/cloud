import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { sql, eq, and, inArray } from 'drizzle-orm';
import { isEmailBlacklistedByDomain } from '@kilocode/worker-utils/account-access';
import { listBlacklistedDomains } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { BLOCKED_REASON, blockableUserCondition } from '@/lib/abuse/block-blacklisted-domains';
import { blockUsersAndCloseSockets, unblockedUserCondition } from '@/lib/user/block';
import { isScriptDryRun } from '@/scripts/lib/dry-run';

type UnblockedUser = {
  id: string;
  google_user_email: string;
};

const isDryRun = isScriptDryRun(process.argv, '--run-actually');

async function backfillDomainBlockedUsers() {
  console.log('Starting backfill of domain-blocked users...');
  if (isDryRun) {
    console.log('🔍 DRY RUN MODE - No changes will be made to the database');
  }
  const blacklistDomains = await listBlacklistedDomains();
  console.log(`Blacklisted domains: ${blacklistDomains.join(', ')}`);

  if (blacklistDomains.length === 0) {
    console.log('No blacklisted domains found in database. Exiting.');
    process.exit(0);
  }

  const unblockedUsers: UnblockedUser[] = await db
    .select({
      id: kilocode_users.id,
      google_user_email: kilocode_users.google_user_email,
    })
    .from(kilocode_users)
    .where(and(unblockedUserCondition, blockableUserCondition()));

  console.log(`Found ${unblockedUsers.length} unblocked users`);

  // Filter users whose emails match blacklisted domains
  const usersToBlock = unblockedUsers.filter(user =>
    isEmailBlacklistedByDomain(user.google_user_email, blacklistDomains)
  );

  console.log(`Found ${usersToBlock.length} users matching blacklisted domains`);

  if (usersToBlock.length === 0) {
    console.log('No users to block. Exiting.');
    process.exit(0);
  }

  // Show sample of users to be blocked
  console.log(`\nUsers ${isDryRun ? 'that would be' : 'to be'} blocked (first 10):`);
  usersToBlock.slice(0, 10).forEach(user => {
    const domain = user.google_user_email.split('@')[1];
    console.log(`  - ${user.google_user_email} (domain: ${domain})`);
  });

  if (usersToBlock.length > 10) {
    console.log(`  ... and ${usersToBlock.length - 10} more`);
  }

  await new Promise(resolve => setTimeout(resolve, 5000));

  // Update users in batches to avoid overwhelming the database
  const BATCH_SIZE = 100;
  let blockedCount = 0;

  for (let i = 0; i < usersToBlock.length; i += BATCH_SIZE) {
    const batch = usersToBlock.slice(i, i + BATCH_SIZE);
    const userIds = batch.map(user => user.id);

    try {
      const updatedIds = isDryRun
        ? userIds
        : (
            await blockUsersAndCloseSockets({
              where: sql`${inArray(kilocode_users.id, userIds)} AND ${blockableUserCondition()}`,
              reason: BLOCKED_REASON,
            })
          ).blockedIds;
      blockedCount += updatedIds.length;
      console.log(`Blocked ${blockedCount}/${usersToBlock.length} users`);
    } catch (error) {
      console.error(`Error blocking batch starting at index ${i}:`, error);
      throw error;
    }
  }

  console.log('\n✅ Backfill completed successfully!');
  console.log(`Total users blocked: ${blockedCount}`);

  // Verify the update
  const verificationCheck = await db
    .select({
      count: sql<string>`count(*)`,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.blocked_reason, BLOCKED_REASON));

  console.log(
    `Verification: ${verificationCheck[0].count} users now have blocked_reason='${BLOCKED_REASON}'`
  );
}

// Run the script
backfillDomainBlockedUsers()
  .then(() => {
    console.log('Script completed successfully');
    process.exit(0);
  })
  .catch(error => {
    console.error('Script failed:', error);
    process.exit(1);
  });
