import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, kilocode_users, type Organization } from '@kilocode/db/schema';
import { isNull, eq, and, or, gt, sql } from 'drizzle-orm';
import { ORGANIZATION_TRIAL_DURATION_DAYS } from '@kilocode/organization-entitlement';
import { mutateOrganizationSettings } from '@kilocode/web-shared/lib/organizations/organizations';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { cliConfirm } from '@/scripts/lib/cli-confirm';
import type { ScriptOutcome } from '@/scripts/lib/script-outcome';

async function getTrialOrgs(): Promise<Organization[]> {
  return db
    .select()
    .from(organizations)
    .where(
      and(
        isNull(organizations.deleted_at),
        sql`COALESCE(${organizations.free_trial_end_at}, ${organizations.created_at} + ${ORGANIZATION_TRIAL_DURATION_DAYS} * INTERVAL '1 day') >= NOW()`,
        or(
          isNull(organizations.settings),
          sql`(${organizations.settings}->>'code_indexing_enabled')::boolean IS NOT TRUE`
        )
      )
    );
}
async function getOrgsWithSeats(): Promise<Organization[]> {
  return db
    .select()
    .from(organizations)
    .where(
      and(
        isNull(organizations.deleted_at),
        gt(organizations.seat_count, 0),
        or(
          isNull(organizations.settings),
          sql`(${organizations.settings}->>'code_indexing_enabled')::boolean IS NOT TRUE`
        )
      )
    );
}

async function enableCodeIndexingForOrgs(
  orgs: Organization[],
  adminUserId: string,
  adminEmail: string,
  adminName: string
): Promise<{ successCount: number; errorCount: number }> {
  let successCount = 0;
  let errorCount = 0;

  for (const org of orgs) {
    try {
      process.stdout.write(
        `   [${successCount + errorCount + 1}/${orgs.length}] ${org.name} (${org.id})... `
      );

      await mutateOrganizationSettings(org.id, organization => {
        // Write against the row we locked, not the snapshot taken before the
        // loop, so a concurrent change to another settings field survives.
        if (organization.settings.code_indexing_enabled === true) {
          return organization.settings;
        }
        return {
          ...organization.settings,
          code_indexing_enabled: true,
        };
      });

      await createAuditLog({
        action: 'organization.settings.change',
        actor_email: adminEmail,
        actor_id: adminUserId,
        actor_name: adminName,
        message: '[Script] Code indexing: enabled',
        organization_id: org.id,
      });

      console.log('✅ enabled');
      successCount++;
    } catch (error) {
      console.log(`❌ ${error instanceof Error ? error.message : 'Unknown error'}`);
      console.error('');
      console.error(`   Error details for ${org.name} (${org.id}):`);
      console.error(`   ${error instanceof Error ? error.stack : String(error)}`);
      console.error('');
      errorCount++;
    }
  }

  return { successCount, errorCount };
}

export async function run(): Promise<ScriptOutcome | void> {
  console.log('🚀 Starting code indexing enablement for eligible organizations...');
  console.log('');

  const adminUser = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.google_user_email, 'brian@kilocode.ai'))
    .limit(1);

  if (!adminUser || adminUser.length === 0) {
    throw new Error('Admin user brian@kilocode.ai not found');
  }

  const admin = adminUser[0];
  console.log(`   Using admin user: ${admin.google_user_email}`);
  console.log('');

  console.log('📋 Fetching organizations to enable...');

  const trialOrgs = await getTrialOrgs();
  const seatsOrgs = await getOrgsWithSeats();

  const allOrgs = [...trialOrgs, ...seatsOrgs];

  // Remove duplicates (in case an org matches multiple categories)
  const uniqueOrgs = Array.from(new Map(allOrgs.map(org => [org.id, org])).values());

  console.log(
    `   Found ${uniqueOrgs.length} eligible organizations (without code indexing enabled):`
  );
  console.log(`   - ${trialOrgs.length} in free trial`);
  console.log(`   - ${seatsOrgs.length} with seats`);
  console.log('');

  if (uniqueOrgs.length === 0) {
    console.log('✅ No eligible organizations found. Nothing to do.');
    return;
  }

  if (
    !(await cliConfirm(
      `Do you want to enable code indexing for ${uniqueOrgs.length} organizations?`
    ))
  ) {
    return;
  }
  console.log('');

  console.log('🔧 Enabling code indexing...');
  const { successCount, errorCount } = await enableCodeIndexingForOrgs(
    uniqueOrgs,
    admin.id,
    admin.google_user_email,
    admin.google_user_name
  );

  console.log('');
  console.log('📊 Summary:');
  console.log(`   ✅ Success: ${successCount} organizations`);
  console.log(`   ❌ Errors: ${errorCount} organizations`);
  console.log(`   📦 Total: ${uniqueOrgs.length} organizations`);
  console.log('');

  if (errorCount > 0) {
    console.log('⚠️  Some organizations failed to update. Check the error details above.');
    return { exitCode: 1 };
  }

  console.log('✨ Code indexing enablement complete!');
}
