import { beforeEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import * as React from 'react';

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  maintenance_window_notifications,
  maintenance_windows,
  type User,
} from '@kilocode/db/schema';
import { MaintenanceWindowAudience, MaintenanceWindowStatus } from '@kilocode/db/schema-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { MaintenanceWindowInput } from '@/routers/admin/maintenance-router';
import { createSessionCallerForUser } from '@/routers/test-utils';

let admin: User;
let nonAdmin: User;

const windowInput = {
  title: 'Database upgrade',
  body: 'Expect brief interruptions.',
  affected_services: ['Web app'],
  starts_at: '2026-12-03T12:00:00.000Z',
  ends_at: '2026-12-03T14:00:00.000Z',
  notice_lead_hours: 48,
  audience: 'all' as const,
};

beforeEach(async () => {
  await cleanupDbForTest();
  admin = await insertTestUser({
    google_user_email: `maintenance-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  nonAdmin = await insertTestUser({
    google_user_email: `maintenance-user-${Math.random()}@example.com`,
  });
});

describe('adminMaintenanceRouter', () => {
  it('rejects non-admin callers', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);
    await expect(caller.admin.maintenance.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.admin.maintenance.create(windowInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('creates, lists, and cancels a window', async () => {
    const caller = await createSessionCallerForUser(admin.id);

    const created = await caller.admin.maintenance.create(windowInput);

    expect(created).toMatchObject({
      title: windowInput.title,
      body: windowInput.body,
      affected_services: windowInput.affected_services,
      notice_lead_hours: windowInput.notice_lead_hours,
      audience: windowInput.audience,
      status: 'scheduled',
      created_by: admin.id,
    });
    expect(new Date(created.starts_at).toISOString()).toBe(windowInput.starts_at);
    expect(new Date(created.ends_at).toISOString()).toBe(windowInput.ends_at);

    const list = await caller.admin.maintenance.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: created.id, noticed_recipients: 0 });

    const cancelled = await caller.admin.maintenance.cancel({ id: created.id });
    expect(cancelled).toEqual({ cancelled: true, status: 'cancelled' });

    const again = await caller.admin.maintenance.cancel({ id: created.id });
    expect(again).toEqual({ cancelled: false, status: 'cancelled' });

    const [row] = await db
      .select()
      .from(maintenance_windows)
      .where(eq(maintenance_windows.id, created.id));
    expect(row.status).toBe('cancelled');
    expect(row.cancelled_at).not.toBeNull();
  });

  it('counts only sent notice notifications per window', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const created = await caller.admin.maintenance.create(windowInput);

    await db.insert(maintenance_window_notifications).values([
      {
        window_id: created.id,
        kind: 'notice',
        recipient: 'sent@example.com',
        sent_at: '2026-12-03T10:00:00.000Z',
      },
      {
        window_id: created.id,
        kind: 'notice',
        recipient: 'unsent@example.com',
        sent_at: null,
      },
      {
        window_id: created.id,
        kind: 'cancellation',
        recipient: 'cancelled@example.com',
        sent_at: '2026-12-03T10:00:00.000Z',
      },
    ]);

    const list = await caller.admin.maintenance.list();
    expect(list).toEqual([expect.objectContaining({ id: created.id, noticed_recipients: 1 })]);
  });

  it('defaults audience to all and accepts every canonical audience value', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const { audience: _audience, ...withoutAudience } = windowInput;

    expect(MaintenanceWindowInput.shape.audience.unwrap()).toBe(MaintenanceWindowAudience);

    const defaulted = await caller.admin.maintenance.create(withoutAudience);
    expect(defaulted.audience).toBe('all');

    for (const audience of MaintenanceWindowAudience.options) {
      const created = await caller.admin.maintenance.create({ ...windowInput, audience });
      expect(created.audience).toBe(audience);
    }
  });

  it('maps canonical statuses and audiences explicitly in the admin UI', async () => {
    const globalWithReact = globalThis as { React?: typeof React };
    const previousReact = globalWithReact.React;
    globalWithReact.React = React;
    try {
      const ui = await import('@/app/admin/components/MaintenanceWindows');

      for (const status of MaintenanceWindowStatus.options) {
        const badge = ui.statusBadge[status];
        expect(badge).toBeDefined();
        expect((badge as React.ReactElement<{ children: string }>).props.children).toBe(status);
      }
      expect(ui.statusBadge['unknown' as MaintenanceWindowStatus]).toBeUndefined();

      for (const audience of MaintenanceWindowAudience.options) {
        expect(ui.audienceLabels[audience]).toBeTruthy();
        expect(ui.parseAudience(audience)).toBe(audience);
      }
      expect(Object.keys(ui.audienceLabels).sort()).toEqual(
        [...MaintenanceWindowAudience.options].sort()
      );
      expect(ui.parseAudience('unknown')).toBeUndefined();
    } finally {
      if (previousReact === undefined) {
        delete globalWithReact.React;
      } else {
        globalWithReact.React = previousReact;
      }
    }
  });

  it('rejects a window that does not end after it starts', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.maintenance.create({ ...windowInput, ends_at: windowInput.starts_at })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('reports a missing window on cancel', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.maintenance.cancel({ id: '00000000-0000-4000-8000-000000000000' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reflects created and cancelled windows immediately in the same instance', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    expect(await caller.maintenance.active()).toEqual([]);

    const created = await caller.admin.maintenance.create({
      ...windowInput,
      starts_at: new Date(Date.now() - 1_000).toISOString(),
      ends_at: new Date(Date.now() + 3_600_000).toISOString(),
      notice_lead_hours: 0,
    });
    expect((await caller.maintenance.active()).map(w => w.id)).toEqual([created.id]);

    await caller.admin.maintenance.cancel({ id: created.id });
    expect(await caller.maintenance.active()).toEqual([]);
  });
});
