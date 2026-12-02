import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { kilocode_users, organizations } from '@kilocode/db/schema';
import { restoreSalesDemoOrganization } from '@/lib/organizations/sales-demo';

export function GET(request: Request) {
  return runWebCron(
    request,
    'sales-demo-reset',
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
  const demoOrgs = await db
    .select({
      id: organizations.id,
      created_by_kilo_user_id: organizations.created_by_kilo_user_id,
    })
    .from(organizations)
    .where(
      and(
        sql`${organizations.settings}->>'is_sales_demo' = 'true'`,
        isNull(organizations.deleted_at)
      )
    );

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
