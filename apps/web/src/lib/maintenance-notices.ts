import pLimit from 'p-limit';
import { and, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  maintenance_window_notifications,
  maintenance_windows,
  organization_memberships,
  organizations,
  type MaintenanceWindow,
} from '@kilocode/db/schema';
import type { MaintenanceWindowNotificationKind } from '@kilocode/db/schema-types';
import {
  sendMaintenanceCancelledEmail,
  sendMaintenanceNoticeEmail,
} from '@kilocode/web-shared/lib/email';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const MAINTENANCE_NOTICE_ROLES = ['owner', 'admin'] as const;

type MaintenanceRecipient = {
  organizationId: string;
  email: string;
  firstName: string;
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

async function claimAndSend(params: {
  window: MaintenanceWindow;
  organizationId: string;
  recipient: string;
  kind: MaintenanceWindowNotificationKind;
  send: () => Promise<{ sent: boolean }>;
}): Promise<SendOutcome> {
  const [claim] = await db
    .insert(maintenance_window_notifications)
    .values({
      window_id: params.window.id,
      organization_id: params.organizationId,
      kind: params.kind,
      recipient: params.recipient,
    })
    .onConflictDoNothing()
    .returning({ id: maintenance_window_notifications.id });

  if (!claim) return 'skipped';

  try {
    const result = await params.send();
    if (!result.sent) {
      logExceptInTest('[maintenance-notices] Email not sent; releasing claim', {
        windowId: params.window.id,
        organizationId: params.organizationId,
        kind: params.kind,
        recipient: params.recipient,
      });
      await db
        .delete(maintenance_window_notifications)
        .where(eq(maintenance_window_notifications.id, claim.id));
      return 'failed';
    }

    await db
      .update(maintenance_window_notifications)
      .set({ sent_at: sql`now()` })
      .where(eq(maintenance_window_notifications.id, claim.id));
    return 'sent';
  } catch (error) {
    errorExceptInTest('[maintenance-notices] Email send failed; releasing claim', {
      windowId: params.window.id,
      organizationId: params.organizationId,
      kind: params.kind,
      recipient: params.recipient,
      error,
    });
    await db
      .delete(maintenance_window_notifications)
      .where(eq(maintenance_window_notifications.id, claim.id));
    return 'failed';
  }
}

async function recipientsForOrgs(organizationIds: string[]): Promise<MaintenanceRecipient[]> {
  if (organizationIds.length === 0) return [];

  const rows = await db
    .select({
      organizationId: organization_memberships.organization_id,
      email: kilocode_users.google_user_email,
      name: kilocode_users.google_user_name,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        inArray(organization_memberships.organization_id, organizationIds),
        inArray(organization_memberships.role, [...MAINTENANCE_NOTICE_ROLES]),
        eq(kilocode_users.is_bot, false)
      )
    );

  const seen = new Set<string>();
  const recipients: MaintenanceRecipient[] = [];
  for (const row of rows) {
    if (!row.email) continue;
    const key = `${row.organizationId}:${row.email}`;
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push({
      organizationId: row.organizationId,
      email: row.email,
      firstName: firstNameFromName(row.name),
    });
  }
  return recipients;
}

async function sendWindowNotices(
  window: MaintenanceWindow,
  summary: MaintenanceNoticeDispatchSummary
): Promise<void> {
  const conditions = [isNull(organizations.deleted_at)];
  if (window.audience === 'enterprise') {
    conditions.push(eq(organizations.plan, 'enterprise'));
  }

  const orgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(...conditions));

  const recipients = await recipientsForOrgs(orgs.map(org => org.id));
  summary.noticeWindows++;

  const limit = pLimit(8);
  await Promise.all(
    recipients.map(recipient =>
      limit(async () => {
        const outcome = await claimAndSend({
          window,
          organizationId: recipient.organizationId,
          recipient: recipient.email,
          kind: 'notice',
          send: () =>
            sendMaintenanceNoticeEmail(
              recipient.email,
              windowEmailProps(window, recipient.firstName)
            ),
        });
        if (outcome === 'sent') summary.noticesSent++;
        else if (outcome === 'skipped') summary.noticesSkipped++;
        else summary.noticesFailed++;
      })
    )
  );
}

async function sendWindowCancellations(
  window: MaintenanceWindow,
  summary: MaintenanceNoticeDispatchSummary
): Promise<void> {
  const noticed = await db
    .selectDistinct({
      organizationId: maintenance_window_notifications.organization_id,
      recipient: maintenance_window_notifications.recipient,
    })
    .from(maintenance_window_notifications)
    .where(
      and(
        eq(maintenance_window_notifications.window_id, window.id),
        eq(maintenance_window_notifications.kind, 'notice'),
        isNotNull(maintenance_window_notifications.sent_at)
      )
    );

  if (noticed.length === 0) return;
  summary.cancellationWindows++;

  const emails = [...new Set(noticed.map(row => row.recipient))];
  const users = await db
    .select({ email: kilocode_users.google_user_email, name: kilocode_users.google_user_name })
    .from(kilocode_users)
    .where(inArray(kilocode_users.google_user_email, emails));
  const firstNameByEmail = new Map(users.map(user => [user.email, firstNameFromName(user.name)]));

  for (const row of noticed) {
    const outcome = await claimAndSend({
      window,
      organizationId: row.organizationId,
      recipient: row.recipient,
      kind: 'cancellation',
      send: () =>
        sendMaintenanceCancelledEmail(
          row.recipient,
          windowEmailProps(window, firstNameByEmail.get(row.recipient) ?? 'there')
        ),
    });
    if (outcome === 'sent') summary.cancellationsSent++;
    else if (outcome === 'skipped') summary.cancellationsSkipped++;
    else summary.cancellationsFailed++;
  }
}

export async function dispatchMaintenanceNotices(
  now: Date = new Date()
): Promise<MaintenanceNoticeDispatchSummary> {
  const nowIso = now.toISOString();

  const completed = await db
    .update(maintenance_windows)
    .set({ status: 'completed' })
    .where(
      and(eq(maintenance_windows.status, 'scheduled'), lte(maintenance_windows.ends_at, nowIso))
    );

  const dueNotices = await db
    .select()
    .from(maintenance_windows)
    .where(
      and(
        eq(maintenance_windows.status, 'scheduled'),
        gt(maintenance_windows.ends_at, nowIso),
        lte(
          maintenance_windows.starts_at,
          sql`${nowIso}::timestamptz + (${maintenance_windows.notice_lead_hours} * interval '1 hour')`
        )
      )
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
  };

  for (const window of dueNotices) {
    await sendWindowNotices(window, summary);
  }

  const cancelled = await db
    .select()
    .from(maintenance_windows)
    .where(eq(maintenance_windows.status, 'cancelled'));
  for (const window of cancelled) {
    await sendWindowCancellations(window, summary);
  }

  return summary;
}
