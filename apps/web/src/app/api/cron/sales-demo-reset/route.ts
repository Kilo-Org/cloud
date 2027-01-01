import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, organizations } from '@kilocode/db/schema';
import { restoreSalesDemoOrganization } from '@/lib/organizations/sales-demo';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';

const demoOrganizationSelection = {
  id: organizations.id,
  created_by_kilo_user_id: organizations.created_by_kilo_user_id,
};

function liveSalesDemoWhere() {
  return and(isNull(organizations.deleted_at), isSalesDemoSettings(sql`${organizations.settings}`));
}

async function findDemoOrganizations() {
  return db.select(demoOrganizationSelection).from(organizations).where(liveSalesDemoWhere());
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const demoOrgs = await findDemoOrganizations();

  let reset = 0;
  let failed = 0;

  for (const org of demoOrgs) {
    try {
      const owner = org.created_by_kilo_user_id
        ? await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.id, org.created_by_kilo_user_id),
          })
        : null;

      if (!owner) {
        failed++;
        continue;
      }

      await db.transaction(async tx => {
        await restoreSalesDemoOrganization({
          organizationId: org.id,
          actorUser: owner,
          txn: tx,
        });
      });
      invalidateOrganizationEntitlementCache(org.id);
      reset++;
    } catch (error) {
      failed++;
      console.error(`[sales-demo-reset] Failed to reset demo org ${org.id}:`, error);
      captureException(error, {
        tags: { endpoint: 'cron/sales-demo-reset' },
        extra: { organizationId: org.id },
      });
    }
  }

  return NextResponse.json({ reset, failed });
}
