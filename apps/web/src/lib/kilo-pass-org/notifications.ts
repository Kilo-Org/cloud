import 'server-only';

import {
  kilo_pass_org_agreements,
  kilo_pass_org_notification_deliveries,
  kilo_pass_org_processing_runs,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sendKiloPassOrgBlockedEmail } from '@kilocode/web-shared/lib/email';

const DELIVERY_BATCH_SIZE = 100;
const DELIVERY_SEND_CONCURRENCY = 10;
const MAX_DELIVERY_ATTEMPTS = 3;

export async function dispatchOrganizationPassBlockedNotifications(
  database: typeof db = db
): Promise<{ examined: number; sent: number; failed: number }> {
  const now = new Date();
  const nowIso = now.toISOString();
  const leaseExpiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString();
  const claimed = await database.execute<{ id: string }>(sql`
    UPDATE ${kilo_pass_org_notification_deliveries} AS deliveries
    SET
      status = 'sending',
      lease_expires_at = ${leaseExpiresAt}::timestamptz,
      attempt_count = deliveries.attempt_count + 1,
      updated_at = now()
    WHERE deliveries.id IN (
      SELECT id
      FROM ${kilo_pass_org_notification_deliveries}
      WHERE (
        status = 'pending'
        OR (
          status = 'sending'
          AND lease_expires_at < ${nowIso}::timestamptz
        )
      )
      AND sent_at IS NULL
      AND attempt_count < ${MAX_DELIVERY_ATTEMPTS}
      LIMIT ${DELIVERY_BATCH_SIZE}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING deliveries.id
  `);
  const claimedIds = claimed.rows.map(row => row.id);
  if (!claimedIds.length) return { examined: 0, sent: 0, failed: 0 };

  const deliveries = await database
    .select({
      deliveryId: kilo_pass_org_notification_deliveries.id,
      recipientUserId: kilo_pass_org_notification_deliveries.recipient_kilo_user_id,
      email: kilocode_users.google_user_email,
      organizationId: organizations.id,
      organizationName: organizations.name,
    })
    .from(kilo_pass_org_notification_deliveries)
    .innerJoin(
      kilo_pass_org_processing_runs,
      eq(kilo_pass_org_notification_deliveries.processing_run_id, kilo_pass_org_processing_runs.id)
    )
    .innerJoin(
      kilo_pass_org_agreements,
      eq(kilo_pass_org_processing_runs.agreement_id, kilo_pass_org_agreements.id)
    )
    .innerJoin(organizations, eq(kilo_pass_org_agreements.parent_organization_id, organizations.id))
    .innerJoin(
      kilocode_users,
      eq(kilo_pass_org_notification_deliveries.recipient_kilo_user_id, kilocode_users.id)
    )
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(
          organization_memberships.kilo_user_id,
          kilo_pass_org_notification_deliveries.recipient_kilo_user_id
        )
      )
    )
    .where(
      and(
        inArray(kilo_pass_org_notification_deliveries.id, claimedIds),
        inArray(organization_memberships.role, ORGANIZATION_BILLING_ROLES)
      )
    );

  const failedIds: string[] = [];
  const pendingIds: string[] = [];
  const sentIds: string[] = [];
  const authorizedDeliveryIds = new Set(deliveries.map(delivery => delivery.deliveryId));
  const unauthorizedIds = claimedIds.filter(id => !authorizedDeliveryIds.has(id));
  if (unauthorizedIds.length) {
    await database
      .delete(kilo_pass_org_notification_deliveries)
      .where(inArray(kilo_pass_org_notification_deliveries.id, unauthorizedIds));
  }

  const limit = pLimit(DELIVERY_SEND_CONCURRENCY);
  await Promise.all(
    deliveries.map(candidate =>
      limit(async () => {
        try {
          const result = await sendKiloPassOrgBlockedEmail(candidate.email, {
            organizationId: candidate.organizationId,
            organizationName: candidate.organizationName,
          });
          if (!result.sent) {
            failedIds.push(candidate.deliveryId);
            return;
          }
          sentIds.push(candidate.deliveryId);
        } catch (error) {
          pendingIds.push(candidate.deliveryId);
          captureException(error, {
            tags: { source: 'kilo-pass-org-blocked-notification' },
            extra: {
              deliveryId: candidate.deliveryId,
              organizationId: candidate.organizationId,
              recipientUserId: candidate.recipientUserId,
            },
          });
        }
      })
    )
  );

  let sent = 0;
  let failed = failedIds.length + pendingIds.length;
  if (sentIds.length) {
    try {
      await database
        .update(kilo_pass_org_notification_deliveries)
        .set({
          status: 'sent',
          sent_at: new Date().toISOString(),
          lease_expires_at: null,
        })
        .where(
          and(
            inArray(kilo_pass_org_notification_deliveries.id, sentIds),
            eq(kilo_pass_org_notification_deliveries.status, 'sending'),
            isNull(kilo_pass_org_notification_deliveries.sent_at)
          )
        );
      sent = sentIds.length;
    } catch (error) {
      failed += sentIds.length;
      captureException(error, {
        tags: { source: 'kilo-pass-org-blocked-notification', failure: 'claim-reset' },
        extra: { deliveryIds: sentIds },
      });
    }
  }

  await persistClaimedDeliveryOutcome(database, failedIds, 'failed');
  await persistClaimedDeliveryOutcome(database, pendingIds, 'pending');

  return { examined: claimedIds.length, sent, failed };
}

async function persistClaimedDeliveryOutcome(
  database: typeof db,
  deliveryIds: string[],
  status: 'failed' | 'pending'
) {
  if (!deliveryIds.length) return;
  try {
    await database
      .update(kilo_pass_org_notification_deliveries)
      .set({
        status,
        lease_expires_at: null,
      })
      .where(
        and(
          inArray(kilo_pass_org_notification_deliveries.id, deliveryIds),
          eq(kilo_pass_org_notification_deliveries.status, 'sending'),
          isNull(kilo_pass_org_notification_deliveries.sent_at)
        )
      );
  } catch (error) {
    captureException(error, {
      tags: { source: 'kilo-pass-org-blocked-notification', failure: 'claim-reset' },
      extra: { deliveryIds },
    });
  }
}
