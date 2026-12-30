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

function isInvalidBooleanTextError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== 'object') return false;
    if ((current as { code?: unknown }).code === '22P02') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function liveSalesDemoWhere() {
  return and(isNull(organizations.deleted_at), isSalesDemoSettings(sql`${organizations.settings}`));
}

async function findDemoOrganizations() {
  try {
    return await db
      .select(demoOrganizationSelection)
      .from(organizations)
      .where(
        and(
          liveSalesDemoWhere(),
          // Match the partial index predicate so PostgreSQL can use
          // UQ_organizations_live_sales_demo_per_owner instead of scanning organizations.
          // The text filter above remains necessary because casting also accepts values
          // such as 'yes' and '1'.
          sql`(${organizations.settings}->>'is_sales_demo')::boolean = true`
        )
      );
  } catch (error) {
    // A sequential scan can evaluate the cast on malformed or deleted settings that the
    // text filter would ignore. Fall back to the text-only predicate in that case.
    if (!isInvalidBooleanTextError(error)) throw error;
    return db.select(demoOrganizationSelection).from(organizations).where(liveSalesDemoWhere());
  }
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
