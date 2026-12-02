import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { maintenance_windows, type User } from '@kilocode/db/schema';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { maintenanceRouter } from './maintenance-router';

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
  admin = await insertTestUser({
    google_user_email: `maintenance-router-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
});

afterEach(() => {
  jest.useRealTimers();
});

async function insertWindow(overrides: Partial<typeof maintenance_windows.$inferInsert>) {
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

describe('maintenance.active', () => {
  it('returns only scheduled windows covering the current instant', async () => {
    const active = await insertWindow({ title: 'Active window' });
    await insertWindow({
      title: 'Future window',
      starts_at: '2026-12-03T10:00:00.000Z',
      ends_at: '2026-12-03T14:00:00.000Z',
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

    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      id: active.id,
      title: 'Active window',
      affected_services: ['Web app'],
    });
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
});
