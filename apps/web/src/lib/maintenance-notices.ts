import pLimit from 'p-limit';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  notLike,
  or,
  sql,
} from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  maintenance_window_notifications,
  maintenance_windows,
  organization_memberships,
  organizations,
  type MaintenanceWindow,
} from '@kilocode/db/schema';
import {
  billingOrganization,
  billingOrganizationJoin,
} from '@kilocode/db/organization-entitlement';
import type { MaintenanceWindowNotificationKind } from '@kilocode/db/schema-types';
import { maintenanceWindowAudienceSql } from '@kilocode/web-shared/lib/maintenance/audience';
import {
  sendMaintenanceCancelledEmail,
  sendMaintenanceNoticeEmail,
} from '@kilocode/web-shared/lib/email';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const DEFAULT_MAX_SENDS_PER_RUN = 500;
const STALE_CLAIM_INTERVAL = sql`interval '15 minutes'`;

type MaintenanceRecipient = {
  recipient: string;
  organizationId: string | null;
};

type SendOutcome = 'sent' | 'skipped' | 'failed';

export type MaintenanceNoticeDispatchSummary = {
  windowsMarkedCompleted: number;
  noticeWindows: number;
  noticesSent: number;
  noticesSkipped: number;
  noticesFailed: number;
  cancellationWindows: number;
  cancellationsSent: number;
  cancellationsSkipped: number;
  cancellationsFailed: number;
  batchLimitReached: boolean;
};

function firstNameFromName(name: string | null): string {
  const trimmed = name?.trim();
  if (!trimmed) return 'there';
  return trimmed.split(/\s+/)[0];
}

function windowEmailProps(window: MaintenanceWindow, firstName: string) {
  return {
    firstName,
    title: window.title,
    startsAt: window.starts_at,
    endsAt: window.ends_at,
    affectedServices: window.affected_services,
    adminMessage: window.body,
  };
}

type MaintenanceNoticeSender = {
  notice: typeof sendMaintenanceNoticeEmail;
  cancellation: typeof sendMaintenanceCancelledEmail;
};

const defaultSender: MaintenanceNoticeSender = {
  notice: sendMaintenanceNoticeEmail,
  cancellation: sendMaintenanceCancelledEmail,
};

async function claimAndSend(params: {
  window: MaintenanceWindow;
  organizationId: string | null;
  recipient: string;
  kind: MaintenanceWindowNotificationKind;
  firstName: string;
  sender: MaintenanceNoticeSender;
}): Promise<SendOutcome> {
  // Claim the send, or re-take a claim left behind by a crashed tick once it
  // is stale. A fresh claim, sent row, or terminal failure returns no id.
  // Notice claims are only created while the window is still scheduled, so a
  // cancel that lands mid-run stops the remaining notices.
  const claimResult =
    params.kind === 'notice'
      ? await db.execute<{ id: string }>(sql`
          INSERT INTO maintenance_window_notifications
            (window_id, organization_id, kind, recipient)
          SELECT ${params.window.id}, ${params.organizationId}, ${params.kind}, ${params.recipient}
          WHERE EXISTS (
            SELECT 1 FROM maintenance_windows
            WHERE id = ${params.window.id} AND status = 'scheduled'
          )
          ON CONFLICT (window_id, kind, recipient) DO UPDATE
            SET claimed_at = now(),
                organization_id = EXCLUDED.organization_id
            WHERE maintenance_window_notifications.sent_at IS NULL
              AND maintenance_window_notifications.failed_reason IS NULL
              AND maintenance_window_notifications.claimed_at < now() - ${STALE_CLAIM_INTERVAL}
          RETURNING id
        `)
      : await db.execute<{ id: string }>(sql`
          INSERT INTO maintenance_window_notifications
            (window_id, organization_id, kind, recipient)
          VALUES
            (${params.window.id}, ${params.organizationId}, ${params.kind}, ${params.recipient})
          ON CONFLICT (window_id, kind, recipient) DO UPDATE
            SET claimed_at = now(),
                organization_id = EXCLUDED.organization_id
            WHERE maintenance_window_notifications.sent_at IS NULL
              AND maintenance_window_notifications.failed_reason IS NULL
              AND maintenance_window_notifications.claimed_at < now() - ${STALE_CLAIM_INTERVAL}
          RETURNING id
        `);
  const claimId = claimResult.rows[0]?.id;
  if (!claimId) return 'skipped';

  const props = windowEmailProps(params.window, params.firstName);
  try {
    const result =
      params.kind === 'notice'
        ? await params.sender.notice(params.recipient, props)
        : await params.sender.cancellation(params.recipient, props);
    if (!result.sent) {
      // The address was rejected or the provider is not configured: retrying
      // can never succeed, so keep the claim as a terminal marker.
      logExceptInTest('[maintenance-notices] Email permanently not sent', {
        windowId: params.window.id,
        kind: params.kind,
        recipient: params.recipient,
        reason: result.reason,
      });
      await db.execute(sql`
        UPDATE maintenance_window_notifications
        SET failed_reason = ${result.reason}, claimed_at = now()
        WHERE id = ${claimId}
      `);
      return 'skipped';
    }

    await db.execute(sql`
      UPDATE maintenance_window_notifications
      SET sent_at = now()
      WHERE id = ${claimId}
    `);
    return 'sent';
  } catch (error) {
    errorExceptInTest('[maintenance-notices] Email send failed; releasing claim', {
      windowId: params.window.id,
      kind: params.kind,
      recipient: params.recipient,
      error,
    });
    await releaseClaim(claimId);
    return 'failed';
  }
}

async function releaseClaim(claimId: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM maintenance_window_notifications WHERE id = ${claimId}
  `);
}

async function noticeRecipients(
  window: MaintenanceWindow,
  limit: number,
  nowIso: string
): Promise<MaintenanceRecipient[]> {
  const rows = await db
    .selectDistinctOn([kilocode_users.google_user_email], {
      recipient: kilocode_users.google_user_email,
      organizationId: organization_memberships.organization_id,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(
      and(
        inArray(organization_memberships.role, ['owner', 'admin']),
        eq(kilocode_users.is_bot, false),
        isNull(kilocode_users.blocked_reason),
        isNotNull(kilocode_users.google_user_email),
        notLike(kilocode_users.google_user_email, '%@deleted.invalid'),
        isNull(organizations.deleted_at),
        maintenanceWindowAudienceSql(window.audience),
        notExists(
          db
            .select({ one: sql`1` })
            .from(maintenance_window_notifications)
            .where(
              and(
                eq(maintenance_window_notifications.window_id, window.id),
                eq(maintenance_window_notifications.kind, 'notice'),
                eq(maintenance_window_notifications.recipient, kilocode_users.google_user_email),
                or(
                  isNotNull(maintenance_window_notifications.sent_at),
                  isNotNull(maintenance_window_notifications.failed_reason),
                  sql`${maintenance_window_notifications.claimed_at} >= ${nowIso}::timestamptz - ${STALE_CLAIM_INTERVAL}`
                )
              )
            )
        )
      )
    )
    .orderBy(asc(kilocode_users.google_user_email), asc(organization_memberships.organization_id))
    .limit(limit);

  return rows.map(row => ({
    recipient: row.recipient,
    organizationId: row.organizationId,
  }));
}

async function noticeRecipientsRemain(window: MaintenanceWindow): Promise<boolean> {
  const rows = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(
      and(
        inArray(organization_memberships.role, ['owner', 'admin']),
        eq(kilocode_users.is_bot, false),
        isNull(kilocode_users.blocked_reason),
        isNotNull(kilocode_users.google_user_email),
        notLike(kilocode_users.google_user_email, '%@deleted.invalid'),
        isNull(organizations.deleted_at),
        maintenanceWindowAudienceSql(window.audience),
        notExists(
          db
            .select({ one: sql`1` })
            .from(maintenance_window_notifications)
            .where(
              and(
                eq(maintenance_window_notifications.window_id, window.id),
                eq(maintenance_window_notifications.kind, 'notice'),
                eq(maintenance_window_notifications.recipient, kilocode_users.google_user_email),
                or(
                  isNotNull(maintenance_window_notifications.sent_at),
                  isNotNull(maintenance_window_notifications.failed_reason)
                )
              )
            )
        )
      )
    )
    .limit(1);
  return rows.length > 0;
}

async function cancellationRecipients(
  window: MaintenanceWindow,
  limit: number,
  nowIso: string
): Promise<MaintenanceRecipient[]> {
  const result = await db.execute<{ recipient: string; organization_id: string | null }>(sql`
    SELECT DISTINCT ON (n.recipient)
      n.recipient,
      n.organization_id::text AS organization_id
    FROM maintenance_window_notifications n
    INNER JOIN kilocode_users u ON u.google_user_email = n.recipient
    WHERE n.window_id = ${window.id}
      AND n.kind = 'notice'
      AND n.sent_at IS NOT NULL
      AND n.failed_reason IS NULL
      AND u.is_bot = false
      AND u.blocked_reason IS NULL
      AND u.google_user_email NOT LIKE '%@deleted.invalid'
      AND NOT EXISTS (
        SELECT 1 FROM maintenance_window_notifications c
        WHERE c.window_id = n.window_id
          AND c.kind = 'cancellation'
          AND c.recipient = n.recipient
          AND (
            c.sent_at IS NOT NULL
            OR c.failed_reason IS NOT NULL
            OR c.claimed_at >= ${nowIso}::timestamptz - ${STALE_CLAIM_INTERVAL}
          )
      )
    ORDER BY n.recipient
    LIMIT ${limit}
  `);
  return result.rows.map(row => ({
    recipient: row.recipient,
    organizationId: row.organization_id,
  }));
}

async function cancellationRecipientsRemain(
  window: MaintenanceWindow,
  nowIso: string
): Promise<boolean> {
  const result = await db.execute<{ remaining: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1
      FROM maintenance_window_notifications n
      INNER JOIN kilocode_users u ON u.google_user_email = n.recipient
      WHERE n.window_id = ${window.id}
        AND n.kind = 'notice'
        AND n.failed_reason IS NULL
        AND (
          n.sent_at IS NOT NULL
          OR n.claimed_at >= ${nowIso}::timestamptz - ${STALE_CLAIM_INTERVAL}
        )
        AND u.is_bot = false
        AND u.blocked_reason IS NULL
        AND u.google_user_email NOT LIKE '%@deleted.invalid'
        AND NOT EXISTS (
          SELECT 1 FROM maintenance_window_notifications c
          WHERE c.window_id = n.window_id
            AND c.kind = 'cancellation'
            AND c.recipient = n.recipient
            AND (c.sent_at IS NOT NULL OR c.failed_reason IS NOT NULL)
        )
    ) AS remaining
  `);
  return result.rows[0]?.remaining === true;
}

async function firstNameByEmail(emails: string[]): Promise<Map<string, string>> {
  if (emails.length === 0) return new Map();
  const result = await db.execute<{ email: string; name: string | null }>(sql`
    SELECT google_user_email AS email, google_user_name AS name
    FROM kilocode_users
    WHERE google_user_email IN (${sql.join(
      emails.map(email => sql`${email}`),
      sql`, `
    )})
  `);
  return new Map(result.rows.map(row => [row.email, firstNameFromName(row.name)]));
}

const BATCH_COUNTERS = {
  notice: {
    windows: 'noticeWindows',
    sent: 'noticesSent',
    skipped: 'noticesSkipped',
    failed: 'noticesFailed',
  },
  cancellation: {
    windows: 'cancellationWindows',
    sent: 'cancellationsSent',
    skipped: 'cancellationsSkipped',
    failed: 'cancellationsFailed',
  },
} as const;

export async function dispatchMaintenanceNotices(
  now: Date = new Date(),
  options: { maxSends?: number; sender?: MaintenanceNoticeSender } = {}
): Promise<MaintenanceNoticeDispatchSummary> {
  const nowIso = now.toISOString();
  const maxSends = options.maxSends ?? DEFAULT_MAX_SENDS_PER_RUN;
  const sender = options.sender ?? defaultSender;

  const completed = await db
    .update(maintenance_windows)
    .set({ status: 'completed' })
    .where(
      and(eq(maintenance_windows.status, 'scheduled'), lte(maintenance_windows.ends_at, nowIso))
    );

  const summary: MaintenanceNoticeDispatchSummary = {
    windowsMarkedCompleted: completed.rowCount ?? 0,
    noticeWindows: 0,
    noticesSent: 0,
    noticesSkipped: 0,
    noticesFailed: 0,
    cancellationWindows: 0,
    cancellationsSent: 0,
    cancellationsSkipped: 0,
    cancellationsFailed: 0,
    batchLimitReached: false,
  };

  let budget = maxSends;
  const limit = pLimit(8);

  async function dispatchWindowBatch(
    kind: MaintenanceWindowNotificationKind,
    windows: MaintenanceWindow[]
  ): Promise<void> {
    const counters = BATCH_COUNTERS[kind];

    for (const window of windows) {
      if (budget <= 0) {
        summary.batchLimitReached = true;
        break;
      }
      summary[counters.windows]++;
      const recipients =
        kind === 'notice'
          ? await noticeRecipients(window, budget, nowIso)
          : await cancellationRecipients(window, budget, nowIso);
      const names = await firstNameByEmail(recipients.map(row => row.recipient));
      let failed = 0;
      let claimed = 0;

      await Promise.all(
        recipients.map(recipient =>
          limit(async () => {
            if (claimed >= budget) return;
            claimed++;
            const outcome = await claimAndSend({
              window,
              organizationId: recipient.organizationId,
              recipient: recipient.recipient,
              kind,
              firstName: names.get(recipient.recipient) ?? 'there',
              sender,
            });
            if (outcome === 'sent') summary[counters.sent]++;
            else if (outcome === 'skipped') summary[counters.skipped]++;
            else {
              summary[counters.failed]++;
              failed++;
            }
          })
        )
      );

      budget -= claimed;

      const hasRemaining =
        failed === 0
          ? kind === 'notice'
            ? await noticeRecipientsRemain(window)
            : await cancellationRecipientsRemain(window, nowIso)
          : true;
      if (failed === 0 && !hasRemaining) {
        await db
          .update(maintenance_windows)
          .set(
            kind === 'notice'
              ? { notices_completed_at: sql`now()` }
              : { cancellations_completed_at: sql`now()` }
          )
          .where(eq(maintenance_windows.id, window.id));
      }
      if (budget <= 0 && hasRemaining) {
        summary.batchLimitReached = true;
        break;
      }
    }
  }

  const dueNotices = await db
    .select()
    .from(maintenance_windows)
    .where(
      and(
        eq(maintenance_windows.status, 'scheduled'),
        isNull(maintenance_windows.notices_completed_at),
        gt(maintenance_windows.ends_at, nowIso),
        lte(
          maintenance_windows.starts_at,
          sql`${nowIso}::timestamptz + (${maintenance_windows.notice_lead_hours} * interval '1 hour')`
        )
      )
    );

  await dispatchWindowBatch('notice', dueNotices);

  const cancelledWindows = await db
    .select()
    .from(maintenance_windows)
    .where(
      and(
        eq(maintenance_windows.status, 'cancelled'),
        isNull(maintenance_windows.cancellations_completed_at)
      )
    );

  await dispatchWindowBatch('cancellation', cancelledWindows);

  return summary;
}
