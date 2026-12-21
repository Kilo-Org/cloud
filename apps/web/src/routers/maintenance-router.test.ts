import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  maintenance_windows,
  organization_memberships,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { invalidateActiveMaintenanceWindowsCache, maintenanceRouter } from './maintenance-router';

const createCaller = createCallerFactory(maintenanceRouter);

let admin: User;

beforeEach(async () => {
  jest.useFakeTimers({
    now: new Date('2026-12-02T12:00:00.000Z'),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
  await cleanupDbForTest();
  invalidateActiveMaintenanceWindowsCache();
  admin = await insertTestUser({
    google_user_email: `maintenance-router-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  invalidateActiveMaintenanceWindowsCache();
  jest.useRealTimers();
});

async function insertWindow(overrides: Partial<typeof maintenance_windows.$inferInsert> = {}) {
  const [window] = await db
    .insert(maintenance_windows)
    .values({
      title: 'Window',
      body: '',
      affected_services: ['Web app'],
      starts_at: '2026-12-02T10:00:00.000Z',
      ends_at: '2026-12-02T14:00:00.000Z',
      status: 'scheduled',
      created_by: admin.id,
      ...overrides,
    })
    .returning();
  return window;
}

async function insertOrganizationWithOwner(
  name: string,
  ownerId: string,
  options: {
    plan?: 'teams' | 'enterprise';
    parentOrganizationId?: string;
    deletedAt?: string;
  } = {}
) {
  const [organization] = await db
    .insert(organizations)
    .values({
      name,
      plan: options.plan ?? 'teams',
      parent_organization_id: options.parentOrganizationId ?? null,
      ...(options.deletedAt ? { deleted_at: options.deletedAt } : {}),
    })
    .returning();
  await db.insert(organization_memberships).values({
    organization_id: organization.id,
    kilo_user_id: ownerId,
    role: 'owner',
  });
  return organization;
}

describe('maintenance.active', () => {
  it('returns scheduled windows from their lead time through their end', async () => {
    const active = await insertWindow({ title: 'Active window' });
    const upcoming = await insertWindow({
      title: 'Upcoming window',
      starts_at: '2026-12-04T12:00:00.000Z',
      ends_at: '2026-12-04T14:00:00.000Z',
    });
    await insertWindow({
      title: 'Beyond lead time',
      starts_at: '2026-12-10T12:00:00.000Z',
      ends_at: '2026-12-10T14:00:00.000Z',
    });
    await insertWindow({
      title: 'Past window',
      starts_at: '2026-12-01T10:00:00.000Z',
      ends_at: '2026-12-01T14:00:00.000Z',
    });
    await insertWindow({
      title: 'Cancelled window',
      status: 'cancelled',
      cancelled_at: '2026-12-02T09:00:00.000Z',
    });
    await insertWindow({ title: 'Completed window', status: 'completed' });

    const caller = createCaller({ user: admin });
    const windows = await caller.active();

    expect(windows.map(window => window.id)).toEqual([active.id, upcoming.id]);
  });

  it('includes the window at its start and excludes it at its end', async () => {
    await insertWindow({
      title: 'Starting now',
      starts_at: '2026-12-02T12:00:00.000Z',
      ends_at: '2026-12-02T13:00:00.000Z',
    });
    await insertWindow({
      title: 'Ending now',
      starts_at: '2026-12-02T11:00:00.000Z',
      ends_at: '2026-12-02T12:00:00.000Z',
    });

    const caller = createCaller({ user: admin });
    const windows = await caller.active();

    expect(windows.map(window => window.title)).toEqual(['Starting now']);
  });

  it('hides enterprise windows from teams-only users and shows them to enterprise members', async () => {
    const teamsUser = await insertTestUser({
      google_user_email: `teams-user-${Math.random()}@example.com`,
    });
    await createTestOrganization('Teams Org', teamsUser.id, 0, undefined, true);
    const enterpriseUser = await insertTestUser({
      google_user_email: `enterprise-user-${Math.random()}@example.com`,
    });
    await createTestOrganization('Enterprise Org', enterpriseUser.id, 0);

    const allWindow = await insertWindow({ title: 'All' });
    const enterpriseWindow = await insertWindow({
      title: 'Enterprise',
      audience: 'enterprise',
      starts_at: '2026-12-02T11:00:00.000Z',
      ends_at: '2026-12-02T13:00:00.000Z',
    });

    const teamsWindows = await createCaller({ user: teamsUser }).active();
    expect(teamsWindows.map(window => window.id)).toEqual([allWindow.id]);

    const enterpriseWindows = await createCaller({ user: enterpriseUser }).active();
    expect(enterpriseWindows.map(window => window.id)).toEqual([allWindow.id, enterpriseWindow.id]);
  });

  it('serves repeated queries from the cached snapshot and refreshes after the TTL', async () => {
    const window = await insertWindow({ title: 'Cached window' });
    const caller = createCaller({ user: admin });
    const selectSpy = jest.spyOn(readDb, 'select');

    expect((await caller.active()).map(w => w.id)).toEqual([window.id]);
    expect((await caller.active()).map(w => w.id)).toEqual([window.id]);
    expect(selectSpy).toHaveBeenCalledTimes(1);

    jest.setSystemTime(new Date('2026-12-02T12:01:00.000Z'));
    expect((await caller.active()).map(w => w.id)).toEqual([window.id]);
    expect(selectSpy).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent snapshot refreshes', async () => {
    await insertWindow();
    const caller = createCaller({ user: admin });
    const selectSpy = jest.spyOn(readDb, 'select');

    await Promise.all([caller.active(), caller.active(), caller.active()]);

    expect(selectSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps lead-time and end boundaries exact inside the cache TTL', async () => {
    await insertWindow({
      title: 'Boundary window',
      notice_lead_hours: 0,
      starts_at: '2026-12-02T12:00:30.000Z',
      ends_at: '2026-12-02T12:00:50.000Z',
    });
    const caller = createCaller({ user: admin });

    expect(await caller.active()).toEqual([]);

    jest.setSystemTime(new Date('2026-12-02T12:00:30.000Z'));
    expect((await caller.active()).map(w => w.title)).toEqual(['Boundary window']);

    jest.setSystemTime(new Date('2026-12-02T12:00:50.000Z'));
    expect(await caller.active()).toEqual([]);
  });

  it('reflects newly inserted windows after explicit invalidation', async () => {
    const caller = createCaller({ user: admin });
    expect(await caller.active()).toEqual([]);

    const window = await insertWindow({ title: 'New window' });
    expect(await caller.active()).toEqual([]);

    invalidateActiveMaintenanceWindowsCache();
    expect((await caller.active()).map(w => w.id)).toEqual([window.id]);
  });

  it('does not reuse a snapshot when the clock jumps backwards', async () => {
    const caller = createCaller({ user: admin });
    const selectSpy = jest.spyOn(readDb, 'select');

    await caller.active();
    expect(selectSpy).toHaveBeenCalledTimes(1);

    jest.setSystemTime(new Date('2026-12-02T11:59:59.000Z'));
    await caller.active();
    expect(selectSpy).toHaveBeenCalledTimes(2);
  });

  it('skips organization queries when no active window targets enterprise', async () => {
    await insertWindow({ title: 'All' });
    const selectSpy = jest.spyOn(readDb, 'select');

    await createCaller({ user: admin }).active();

    expect(selectSpy).toHaveBeenCalledTimes(1);
  });

  it('inherits the enterprise plan from a live parent billing organization', async () => {
    const childUser = await insertTestUser({
      google_user_email: `child-user-${Math.random()}@example.com`,
    });
    const parent = await insertOrganizationWithOwner('Parent Org', admin.id, {
      plan: 'enterprise',
    });
    await insertOrganizationWithOwner('Child Org', childUser.id, {
      plan: 'teams',
      parentOrganizationId: parent.id,
    });
    const enterpriseWindow = await insertWindow({
      title: 'Enterprise',
      audience: 'enterprise',
      starts_at: '2026-12-02T11:00:00.000Z',
      ends_at: '2026-12-02T13:00:00.000Z',
    });

    const windows = await createCaller({ user: childUser }).active();

    expect(windows.map(w => w.id)).toEqual([enterpriseWindow.id]);
  });

  it('ignores soft-deleted organizations and soft-deleted parent billing organizations', async () => {
    const deletedChildUser = await insertTestUser({
      google_user_email: `deleted-child-${Math.random()}@example.com`,
    });
    await insertOrganizationWithOwner('Deleted Child Org', deletedChildUser.id, {
      plan: 'enterprise',
      deletedAt: '2026-12-02T09:00:00.000Z',
    });
    const deletedParent = await insertOrganizationWithOwner('Deleted Parent Org', admin.id, {
      plan: 'enterprise',
      deletedAt: '2026-12-02T09:00:00.000Z',
    });
    const childOfDeletedParentUser = await insertTestUser({
      google_user_email: `orphan-child-${Math.random()}@example.com`,
    });
    await insertOrganizationWithOwner('Live Child Org', childOfDeletedParentUser.id, {
      plan: 'teams',
      parentOrganizationId: deletedParent.id,
    });
    await insertWindow({
      title: 'Enterprise',
      audience: 'enterprise',
      starts_at: '2026-12-02T11:00:00.000Z',
      ends_at: '2026-12-02T13:00:00.000Z',
    });

    expect(await createCaller({ user: deletedChildUser }).active()).toEqual([]);
    expect(await createCaller({ user: childOfDeletedParentUser }).active()).toEqual([]);
  });
});
