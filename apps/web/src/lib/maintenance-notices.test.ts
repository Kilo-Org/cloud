import { beforeEach, describe, expect, it } from '@jest/globals';
import { and, eq, sql } from 'drizzle-orm';

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  maintenance_window_notifications,
  maintenance_windows,
  organization_memberships,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { dispatchMaintenanceNotices } from './maintenance-notices';

const NOW = new Date('2026-12-02T12:00:00.000Z');

let admin: User;
let owner: User;
let orgAdmin: User;
let member: User;

async function joinOrg(organizationId: string, userId: string, role: 'owner' | 'admin' | 'member') {
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: userId,
    role,
  });
}

async function insertWindow(overrides: Partial<typeof maintenance_windows.$inferInsert> = {}) {
  const [window] = await db
    .insert(maintenance_windows)
    .values({
      title: 'Database upgrade',
      body: 'Expect brief interruptions.',
      affected_services: ['Web app', 'Cloud Agents'],
      starts_at: '2026-12-03T12:00:00.000Z',
      ends_at: '2026-12-03T14:00:00.000Z',
      notice_lead_hours: 72,
      audience: 'all',
      status: 'scheduled',
      created_by: admin.id,
      ...overrides,
    })
    .returning();
  return window;
}

async function notificationRows(
  windowId: string,
  kind: 'notice' | 'cancellation'
): Promise<
  { organizationId: string | null; recipient: string; sent: boolean; failedReason: string | null }[]
> {
  const rows = await db
    .select({
      organizationId: maintenance_window_notifications.organization_id,
      recipient: maintenance_window_notifications.recipient,
      sent_at: maintenance_window_notifications.sent_at,
      failed_reason: maintenance_window_notifications.failed_reason,
    })
    .from(maintenance_window_notifications)
    .where(
      and(
        eq(maintenance_window_notifications.window_id, windowId),
        eq(maintenance_window_notifications.kind, kind)
      )
    );
  return rows.map(row => ({
    organizationId: row.organizationId,
    recipient: row.recipient,
    sent: row.sent_at !== null,
    failedReason: row.failed_reason,
  }));
}

beforeEach(async () => {
  await cleanupDbForTest();

  admin = await insertTestUser({
    google_user_email: `maintenance-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  owner = await insertTestUser({
    google_user_email: `maintenance-owner-${Math.random()}@example.com`,
    google_user_name: 'Olivia Owner',
  });
  orgAdmin = await insertTestUser({
    google_user_email: `maintenance-org-admin-${Math.random()}@example.com`,
    google_user_name: 'Adam Admin',
  });
  member = await insertTestUser({
    google_user_email: `maintenance-member-${Math.random()}@example.com`,
    google_user_name: 'Mia Member',
  });
});

describe('dispatchMaintenanceNotices', () => {
  it('emails active owners and admins once when the lead time opens', async () => {
    const org = await createTestOrganization('Acme', owner.id, 0);
    await joinOrg(org.id, orgAdmin.id, 'admin');
    await joinOrg(org.id, member.id, 'member');
    const window = await insertWindow();

    const first = await dispatchMaintenanceNotices(NOW);

    expect(first.noticesSent).toBe(2);
    const firstRows = await notificationRows(window.id, 'notice');
    expect(firstRows.map(row => row.recipient).sort()).toEqual(
      [owner.google_user_email, orgAdmin.google_user_email].sort()
    );
    expect(firstRows.every(row => row.sent)).toBe(true);
    expect(firstRows.map(row => row.recipient)).not.toContain(member.google_user_email);

    const second = await dispatchMaintenanceNotices(NOW);

    expect(second.noticesSent).toBe(0);
    expect(second.noticeWindows).toBe(0);
    expect(await notificationRows(window.id, 'notice')).toHaveLength(2);
  });

  it('does not email before the lead time opens', async () => {
    await createTestOrganization('Acme', owner.id, 0);
    const window = await insertWindow({
      starts_at: '2026-12-10T12:00:00.000Z',
      ends_at: '2026-12-10T14:00:00.000Z',
      notice_lead_hours: 72,
    });

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.noticeWindows).toBe(0);
    expect(await notificationRows(window.id, 'notice')).toHaveLength(0);
  });

  it('limits the enterprise audience to enterprise organizations', async () => {
    const teams = await createTestOrganization('Teams Co', owner.id, 0, undefined, true);
    const teamsOwner = await insertTestUser({
      google_user_email: `teams-owner-${Math.random()}@example.com`,
    });
    await joinOrg(teams.id, teamsOwner.id, 'owner');

    const enterprise = await createTestOrganization('Enterprise Co', orgAdmin.id, 0);
    const enterpriseOwner = await insertTestUser({
      google_user_email: `enterprise-owner-${Math.random()}@example.com`,
    });
    await joinOrg(enterprise.id, enterpriseOwner.id, 'owner');

    const window = await insertWindow({ audience: 'enterprise' });

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.noticesSent).toBe(2);
    const recipients = (await notificationRows(window.id, 'notice')).map(row => row.recipient);
    expect(recipients).toContain(enterpriseOwner.google_user_email);
    expect(recipients).not.toContain(teamsOwner.google_user_email);
  });

  it('inherits the enterprise audience from a live parent billing organization', async () => {
    const parentOwner = await insertTestUser({
      google_user_email: `enterprise-parent-owner-${Math.random()}@example.com`,
    });
    const parent = await createTestOrganization('Enterprise Parent', parentOwner.id, 0);
    const childOwner = await insertTestUser({
      google_user_email: `enterprise-child-owner-${Math.random()}@example.com`,
    });
    const child = await createTestOrganization('Teams Child', childOwner.id, 0, undefined, true);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    const window = await insertWindow({ audience: 'enterprise' });

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.noticesSent).toBe(2);
    const recipients = (await notificationRows(window.id, 'notice')).map(row => row.recipient);
    expect(recipients).toContain(parentOwner.google_user_email);
    expect(recipients).toContain(childOwner.google_user_email);
  });

  it('excludes soft-deleted organizations and children of soft-deleted enterprise parents', async () => {
    const deletedOrgOwner = await insertTestUser({
      google_user_email: `deleted-enterprise-owner-${Math.random()}@example.com`,
    });
    const deletedOrg = await createTestOrganization('Deleted Enterprise', deletedOrgOwner.id, 0);
    await db
      .update(organizations)
      .set({ deleted_at: '2026-12-02T09:00:00.000Z' })
      .where(eq(organizations.id, deletedOrg.id));

    const deletedParentOwner = await insertTestUser({
      google_user_email: `deleted-parent-owner-${Math.random()}@example.com`,
    });
    const deletedParent = await createTestOrganization(
      'Deleted Enterprise Parent',
      deletedParentOwner.id,
      0
    );
    await db
      .update(organizations)
      .set({ deleted_at: '2026-12-02T09:00:00.000Z' })
      .where(eq(organizations.id, deletedParent.id));

    const orphanChildOwner = await insertTestUser({
      google_user_email: `orphan-child-owner-${Math.random()}@example.com`,
    });
    const orphanChild = await createTestOrganization(
      'Orphan Child',
      orphanChildOwner.id,
      0,
      undefined,
      true
    );
    await db
      .update(organizations)
      .set({ parent_organization_id: deletedParent.id })
      .where(eq(organizations.id, orphanChild.id));

    const window = await insertWindow({ audience: 'enterprise' });

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.noticesSent).toBe(0);
    expect(await notificationRows(window.id, 'notice')).toHaveLength(0);
  });

  it('sends nothing for a window cancelled before its notice went out', async () => {
    await createTestOrganization('Acme', owner.id, 0);
    const window = await insertWindow({
      status: 'cancelled',
      cancelled_at: '2026-12-02T11:00:00.000Z',
    });

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.noticesSent).toBe(0);
    expect(summary.cancellationsSent).toBe(0);
    expect(await notificationRows(window.id, 'notice')).toHaveLength(0);
    expect(await notificationRows(window.id, 'cancellation')).toHaveLength(0);
    const [row] = await db
      .select({ completed: maintenance_windows.cancellations_completed_at })
      .from(maintenance_windows)
      .where(eq(maintenance_windows.id, window.id));
    expect(row.completed).not.toBeNull();
  });

  it('emails a cancellation once for a window that already sent notices', async () => {
    const org = await createTestOrganization('Acme', owner.id, 0);
    const window = await insertWindow({
      status: 'cancelled',
      cancelled_at: '2026-12-02T11:00:00.000Z',
    });
    await db.insert(maintenance_window_notifications).values({
      window_id: window.id,
      organization_id: org.id,
      kind: 'notice',
      recipient: owner.google_user_email!,
      sent_at: '2026-12-02T10:00:00.000Z',
    });

    const first = await dispatchMaintenanceNotices(NOW);
    const second = await dispatchMaintenanceNotices(NOW);

    expect(first.cancellationsSent).toBe(1);
    expect(second.cancellationsSent).toBe(0);
    expect(second.cancellationWindows).toBe(0);
    const cancellations = await notificationRows(window.id, 'cancellation');
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0].recipient).toBe(owner.google_user_email);
    expect(cancellations[0].sent).toBe(true);
  });

  it('sends one email per person across a parent and its sub-organizations', async () => {
    const parent = await createTestOrganization('Parent', owner.id, 0);
    const child = await createTestOrganization('Child', owner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const window = await insertWindow();

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.noticesSent).toBe(1);
    const rows = await notificationRows(window.id, 'notice');
    expect(rows).toHaveLength(1);
    expect(rows[0].recipient).toBe(owner.google_user_email);
  });

  it('finishes a window over multiple ticks when the batch limit is reached', async () => {
    const org = await createTestOrganization('Acme', owner.id, 0);
    const secondOwner = await insertTestUser({
      google_user_email: `second-owner-${Math.random()}@example.com`,
    });
    await joinOrg(org.id, secondOwner.id, 'owner');
    const window = await insertWindow();

    const first = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(first.noticesSent).toBe(1);
    expect(first.batchLimitReached).toBe(true);
    const [afterFirst] = await db
      .select({ completed: maintenance_windows.notices_completed_at })
      .from(maintenance_windows)
      .where(eq(maintenance_windows.id, window.id));
    expect(afterFirst.completed).toBeNull();

    const second = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(second.noticesSent).toBe(1);
    expect(second.batchLimitReached).toBe(false);
    const [afterSecond] = await db
      .select({ completed: maintenance_windows.notices_completed_at })
      .from(maintenance_windows)
      .where(eq(maintenance_windows.id, window.id));
    expect(afterSecond.completed).not.toBeNull();
    expect(await notificationRows(window.id, 'notice')).toHaveLength(2);
  });

  it('shares the batch limit across notice windows', async () => {
    await createTestOrganization('Acme', owner.id, 0);
    const firstWindow = await insertWindow();
    const secondWindow = await insertWindow();

    const first = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(first.noticesSent).toBe(1);
    expect(first.noticeWindows).toBe(1);
    expect(first.batchLimitReached).toBe(true);

    const second = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(second.noticesSent).toBe(1);
    expect(second.noticeWindows).toBe(1);
    expect(second.batchLimitReached).toBe(false);
    expect(await notificationRows(firstWindow.id, 'notice')).toHaveLength(1);
    expect(await notificationRows(secondWindow.id, 'notice')).toHaveLength(1);
  });

  it('shares the batch limit across cancelled windows', async () => {
    const org = await createTestOrganization('Acme', owner.id, 0);
    const firstWindow = await insertWindow({
      status: 'cancelled',
      cancelled_at: '2026-12-02T11:00:00.000Z',
    });
    const secondWindow = await insertWindow({
      status: 'cancelled',
      cancelled_at: '2026-12-02T11:00:00.000Z',
    });
    await db.insert(maintenance_window_notifications).values([
      {
        window_id: firstWindow.id,
        organization_id: org.id,
        kind: 'notice',
        recipient: owner.google_user_email!,
        sent_at: '2026-12-02T10:00:00.000Z',
      },
      {
        window_id: secondWindow.id,
        organization_id: org.id,
        kind: 'notice',
        recipient: owner.google_user_email!,
        sent_at: '2026-12-02T10:00:00.000Z',
      },
    ]);

    const first = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(first.cancellationsSent).toBe(1);
    expect(first.cancellationWindows).toBe(1);
    expect(first.batchLimitReached).toBe(true);

    const second = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(second.cancellationsSent).toBe(1);
    expect(second.cancellationWindows).toBe(1);
    expect(second.batchLimitReached).toBe(false);
    expect(await notificationRows(firstWindow.id, 'cancellation')).toHaveLength(1);
    expect(await notificationRows(secondWindow.id, 'cancellation')).toHaveLength(1);
  });

  it('shares the batch limit from notice dispatch into cancellation dispatch', async () => {
    const org = await createTestOrganization('Acme', owner.id, 0);
    const noticeWindow = await insertWindow();
    const cancelledWindow = await insertWindow({
      status: 'cancelled',
      cancelled_at: '2026-12-02T11:00:00.000Z',
    });
    await db.insert(maintenance_window_notifications).values({
      window_id: cancelledWindow.id,
      organization_id: org.id,
      kind: 'notice',
      recipient: owner.google_user_email!,
      sent_at: '2026-12-02T10:00:00.000Z',
    });

    const first = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(first.noticesSent).toBe(1);
    expect(first.cancellationsSent).toBe(0);
    expect(first.cancellationWindows).toBe(0);
    expect(first.batchLimitReached).toBe(true);

    const second = await dispatchMaintenanceNotices(NOW, { maxSends: 1 });

    expect(second.noticesSent).toBe(0);
    expect(second.cancellationsSent).toBe(1);
    expect(second.batchLimitReached).toBe(false);
    expect(await notificationRows(noticeWindow.id, 'notice')).toHaveLength(1);
    expect(await notificationRows(cancelledWindow.id, 'cancellation')).toHaveLength(1);
  });

  it('re-takes a stale claim left by a crashed tick', async () => {
    const org = await createTestOrganization('Acme', owner.id, 0);
    const window = await insertWindow();
    await db.insert(maintenance_window_notifications).values({
      window_id: window.id,
      organization_id: org.id,
      kind: 'notice',
      recipient: owner.google_user_email!,
      claimed_at: '2026-12-02T11:00:00.000Z',
      sent_at: null,
    });

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.noticesSent).toBe(1);
    const rows = await notificationRows(window.id, 'notice');
    expect(rows).toHaveLength(1);
    expect(rows[0].sent).toBe(true);
  });

  it.each(['provider_not_configured'] as const)(
    'records %s as a terminal skip and still completes the window',
    async reason => {
      await createTestOrganization('Acme', owner.id, 0);
      const window = await insertWindow();

      const summary = await dispatchMaintenanceNotices(NOW, {
        sender: {
          notice: async () => ({ sent: false, reason }),
          cancellation: async () => ({ sent: true }),
        },
      });

      expect(summary.noticesSkipped).toBe(1);
      expect(summary.noticesFailed).toBe(0);
      const rows = await notificationRows(window.id, 'notice');
      expect(rows).toHaveLength(1);
      expect(rows[0].sent).toBe(false);
      expect(rows[0].failedReason).toBe(reason);
      const [row] = await db
        .select({ completed: maintenance_windows.notices_completed_at })
        .from(maintenance_windows)
        .where(eq(maintenance_windows.id, window.id));
      expect(row.completed).not.toBeNull();
    }
  );

  it('releases the claim for a thrown send error and retries on the next tick', async () => {
    await createTestOrganization('Acme', owner.id, 0);
    const window = await insertWindow();
    let attempts = 0;
    const sender = {
      notice: async () => {
        attempts++;
        if (attempts === 1) throw new Error('smtp timeout');
        return { sent: true as const };
      },
      cancellation: async () => ({ sent: true as const }),
    };

    const first = await dispatchMaintenanceNotices(NOW, { sender });

    expect(first.noticesFailed).toBe(1);
    expect(await notificationRows(window.id, 'notice')).toHaveLength(0);

    const second = await dispatchMaintenanceNotices(NOW, { sender });

    expect(second.noticesSent).toBe(1);
    const rows = await notificationRows(window.id, 'notice');
    expect(rows).toHaveLength(1);
    expect(rows[0].sent).toBe(true);
  });

  it('stops notices when the window is cancelled mid-run and still cancels notices already sent', async () => {
    const org = await createTestOrganization('Acme', owner.id, 0);
    const secondOwner = await insertTestUser({
      google_user_email: `second-owner-${Math.random()}@example.com`,
    });
    await joinOrg(org.id, secondOwner.id, 'owner');
    const window = await insertWindow();
    let sends = 0;

    const first = await dispatchMaintenanceNotices(NOW, {
      maxSends: 1,
      sender: {
        notice: async () => {
          sends++;
          await db
            .update(maintenance_windows)
            .set({ status: 'cancelled', cancelled_at: sql`now()` })
            .where(eq(maintenance_windows.id, window.id));
          return { sent: true as const };
        },
        cancellation: async () => ({ sent: true as const }),
      },
    });
    const second = await dispatchMaintenanceNotices(NOW);

    expect(sends).toBe(1);
    expect(first.noticesSent).toBe(1);
    expect(second.noticesSent).toBe(0);
    expect(second.cancellationsSent).toBe(1);
    const notices = await notificationRows(window.id, 'notice');
    expect(notices).toHaveLength(1);
    const cancellations = await notificationRows(window.id, 'cancellation');
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0].recipient).toBe(notices[0].recipient);
  });

  it('marks ended windows completed instead of notifying them', async () => {
    await createTestOrganization('Acme', owner.id, 0);
    const window = await insertWindow({
      starts_at: '2026-12-01T10:00:00.000Z',
      ends_at: '2026-12-01T12:00:00.000Z',
    });

    const summary = await dispatchMaintenanceNotices(NOW);

    expect(summary.windowsMarkedCompleted).toBe(1);
    expect(await notificationRows(window.id, 'notice')).toHaveLength(0);
    const [row] = await db
      .select({ status: maintenance_windows.status })
      .from(maintenance_windows)
      .where(eq(maintenance_windows.id, window.id));
    expect(row.status).toBe('completed');
  });
});
