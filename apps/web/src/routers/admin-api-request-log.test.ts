import { db } from '@kilocode/web-shared/lib/drizzle';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { kilocode_users } from '@kilocode/db/schema';
import { inArray } from 'drizzle-orm';

describe('admin.apiRequestLog.checkAccess authorization', () => {
  const createdUserIds: string[] = [];

  async function createUser(overrides: Parameters<typeof insertTestUser>[0]) {
    const user = await insertTestUser(overrides);
    createdUserIds.push(user.id);
    return user;
  }

  afterEach(async () => {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    createdUserIds.length = 0;
  });

  test('requires API request log export access', async () => {
    const nonAdmin = await createUser({});
    const admin = await createUser({ is_admin: true });
    const sessionViewer = await createUser({ is_admin: true, can_view_sessions: true });

    await expect(
      (await createSessionCallerForUser(nonAdmin.id)).admin.apiRequestLog.checkAccess()
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Admin access required' });
    await expect(
      (await createSessionCallerForUser(admin.id)).admin.apiRequestLog.checkAccess()
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'API request log export access required',
    });
    await expect(
      (await createSessionCallerForUser(sessionViewer.id)).admin.apiRequestLog.checkAccess()
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'API request log export access required',
    });
  });

  test('grants access to an API request log exporter', async () => {
    const exporter = await createUser({ is_admin: true, can_export_api_request_logs: true });

    await expect(
      (await createSessionCallerForUser(exporter.id)).admin.apiRequestLog.checkAccess()
    ).resolves.toEqual({ ok: true });
  });
});
