import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  canCurrentUserExportApiRequestLogs,
  canCurrentUserExportOrgUsage,
  canCurrentUserUseInternalReadProxy,
  canCurrentUserViewSessions,
  userCanExportApiRequestLogs,
  userCanExportOrgUsage,
  userCanUseInternalReadProxy,
  userCanViewSessions,
  userIsSuperadmin,
} from '@/lib/admin/admin-permissions';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { kilocode_users } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';

describe('admin permissions', () => {
  it.each([
    [{ is_admin: false, is_super_admin: false }, false],
    [{ is_admin: false, is_super_admin: true }, false],
    [{ is_admin: true, is_super_admin: false }, false],
    [{ is_admin: true, is_super_admin: true }, true],
  ] as const)('evaluates superadmin state %#', (permissions, expected) => {
    expect(userIsSuperadmin(defineTestUser(permissions))).toBe(expected);
  });

  it.each([
    [{ is_admin: false, can_view_sessions: false }, false],
    [{ is_admin: false, can_view_sessions: true }, false],
    [{ is_admin: true, can_view_sessions: false }, false],
    [{ is_admin: true, can_view_sessions: true }, true],
  ] as const)('evaluates session-viewer state %#', (permissions, expected) => {
    expect(userCanViewSessions(defineTestUser(permissions))).toBe(expected);
  });

  it.each([
    [{ is_admin: false, can_export_api_request_logs: false }, false],
    [{ is_admin: false, can_export_api_request_logs: true }, false],
    [{ is_admin: true, can_export_api_request_logs: false }, false],
    [{ is_admin: true, can_export_api_request_logs: true }, true],
  ] as const)('evaluates API request log exporter state %#', (permissions, expected) => {
    expect(userCanExportApiRequestLogs(defineTestUser(permissions))).toBe(expected);
  });

  it.each([
    [{ is_admin: false, can_export_org_usage: false }, false],
    [{ is_admin: false, can_export_org_usage: true }, false],
    [{ is_admin: true, can_export_org_usage: false }, false],
    [{ is_admin: true, can_export_org_usage: true }, true],
  ] as const)('evaluates organization usage exporter state %#', (permissions, expected) => {
    expect(userCanExportOrgUsage(defineTestUser(permissions))).toBe(expected);
  });

  it.each([
    [{ is_admin: false, can_use_internal_read_proxy: false }, false],
    [{ is_admin: false, can_use_internal_read_proxy: true }, false],
    [{ is_admin: true, can_use_internal_read_proxy: false }, false],
    [{ is_admin: true, can_use_internal_read_proxy: true }, true],
  ] as const)('evaluates internal read proxy user state %#', (permissions, expected) => {
    expect(userCanUseInternalReadProxy(defineTestUser(permissions))).toBe(expected);
  });

  it('enforces every subordinate permission database invariant', async () => {
    await expect(insertTestUser({ is_admin: false, is_super_admin: true })).rejects.toThrow();
    await expect(insertTestUser({ is_admin: false, can_view_sessions: true })).rejects.toThrow();
    await expect(
      insertTestUser({ is_admin: false, can_export_api_request_logs: true })
    ).rejects.toThrow();

    const admin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      can_view_sessions: true,
      can_manage_credits: true,
      can_export_api_request_logs: true,
      can_export_org_usage: true,
      can_use_internal_read_proxy: true,
    });

    await expect(
      db.update(kilocode_users).set({ is_admin: false }).where(eq(kilocode_users.id, admin.id))
    ).rejects.toThrow();

    await expect(
      db
        .update(kilocode_users)
        .set({
          is_admin: false,
          is_super_admin: false,
          can_view_sessions: false,
          can_manage_credits: false,
          can_export_api_request_logs: false,
          can_export_org_usage: false,
          can_use_internal_read_proxy: false,
        })
        .where(eq(kilocode_users.id, admin.id))
    ).resolves.toBeDefined();
  });

  describe('canCurrentUserViewSessions', () => {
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

    it('follows the stored permission of the caller', async () => {
      const viewer = await createUser({ is_admin: true, can_view_sessions: true });
      const admin = await createUser({ is_admin: true });

      expect(await canCurrentUserViewSessions(viewer.id)).toBe(true);
      expect(await canCurrentUserViewSessions(admin.id)).toBe(false);
    });

    it('follows a permission change without a new sign-in', async () => {
      const admin = await createUser({ is_admin: true });

      expect(await canCurrentUserViewSessions(admin.id)).toBe(false);

      await db
        .update(kilocode_users)
        .set({ can_view_sessions: true })
        .where(eq(kilocode_users.id, admin.id));

      expect(await canCurrentUserViewSessions(admin.id)).toBe(true);
    });

    it('rejects a blocked admin and an unknown user', async () => {
      const blocked = await createUser({
        is_admin: true,
        can_view_sessions: true,
        blocked_reason: 'manual block',
      });

      expect(await canCurrentUserViewSessions(blocked.id)).toBe(false);
      expect(await canCurrentUserViewSessions('missing-admin-user')).toBe(false);
    });

    it('refuses an admin whose block timestamp is set', async () => {
      const blocked = await createUser({
        is_admin: true,
        can_view_sessions: true,
        blocked_at: '2026-01-15T12:00:00.000Z',
      });

      expect(await canCurrentUserViewSessions(blocked.id)).toBe(false);
    });
  });

  describe('canCurrentUserExportApiRequestLogs', () => {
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

    it('requires the exporter permission rather than session viewing', async () => {
      const exporter = await createUser({ is_admin: true, can_export_api_request_logs: true });
      const sessionViewer = await createUser({ is_admin: true, can_view_sessions: true });

      expect(await canCurrentUserExportApiRequestLogs(exporter.id)).toBe(true);
      expect(await canCurrentUserExportApiRequestLogs(sessionViewer.id)).toBe(false);
      expect(await canCurrentUserViewSessions(exporter.id)).toBe(false);
    });

    it('follows a permission change without a new sign-in', async () => {
      const admin = await createUser({ is_admin: true });

      expect(await canCurrentUserExportApiRequestLogs(admin.id)).toBe(false);

      await db
        .update(kilocode_users)
        .set({ can_export_api_request_logs: true })
        .where(eq(kilocode_users.id, admin.id));

      expect(await canCurrentUserExportApiRequestLogs(admin.id)).toBe(true);
    });

    it('rejects a blocked admin and an unknown user', async () => {
      const blocked = await createUser({
        is_admin: true,
        can_export_api_request_logs: true,
        blocked_reason: 'manual block',
      });

      expect(await canCurrentUserExportApiRequestLogs(blocked.id)).toBe(false);
      expect(await canCurrentUserExportApiRequestLogs('missing-admin-user')).toBe(false);
    });

    it('refuses an exporter whose block timestamp is set', async () => {
      const blocked = await createUser({
        is_admin: true,
        can_export_api_request_logs: true,
        blocked_at: '2026-01-15T12:00:00.000Z',
      });

      expect(await canCurrentUserExportApiRequestLogs(blocked.id)).toBe(false);
    });
  });

  describe('canCurrentUserExportOrgUsage', () => {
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

    it('requires its own permission rather than another exporter permission', async () => {
      const exporter = await createUser({ is_admin: true, can_export_org_usage: true });
      const logExporter = await createUser({ is_admin: true, can_export_api_request_logs: true });

      expect(await canCurrentUserExportOrgUsage(exporter.id)).toBe(true);
      expect(await canCurrentUserExportOrgUsage(logExporter.id)).toBe(false);
      expect(await canCurrentUserExportApiRequestLogs(exporter.id)).toBe(false);
    });

    it('follows a permission change without a new sign-in', async () => {
      const admin = await createUser({ is_admin: true });

      expect(await canCurrentUserExportOrgUsage(admin.id)).toBe(false);

      await db
        .update(kilocode_users)
        .set({ can_export_org_usage: true })
        .where(eq(kilocode_users.id, admin.id));

      expect(await canCurrentUserExportOrgUsage(admin.id)).toBe(true);
    });

    it('rejects a blocked admin and an unknown user', async () => {
      const blocked = await createUser({
        is_admin: true,
        can_export_org_usage: true,
        blocked_reason: 'manual block',
      });

      expect(await canCurrentUserExportOrgUsage(blocked.id)).toBe(false);
      expect(await canCurrentUserExportOrgUsage('missing-admin-user')).toBe(false);
    });
  });

  describe('canCurrentUserUseInternalReadProxy', () => {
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

    it('requires its own permission rather than another admin permission', async () => {
      const proxyUser = await createUser({ is_admin: true, can_use_internal_read_proxy: true });
      const orgExporter = await createUser({ is_admin: true, can_export_org_usage: true });

      expect(await canCurrentUserUseInternalReadProxy(proxyUser.id)).toBe(true);
      expect(await canCurrentUserUseInternalReadProxy(orgExporter.id)).toBe(false);
      expect(await canCurrentUserExportOrgUsage(proxyUser.id)).toBe(false);
    });

    it('follows a permission change without a new sign-in', async () => {
      const admin = await createUser({ is_admin: true, can_use_internal_read_proxy: true });

      expect(await canCurrentUserUseInternalReadProxy(admin.id)).toBe(true);

      await db
        .update(kilocode_users)
        .set({ can_use_internal_read_proxy: false })
        .where(eq(kilocode_users.id, admin.id));

      expect(await canCurrentUserUseInternalReadProxy(admin.id)).toBe(false);
    });

    it('rejects a blocked admin and an unknown user', async () => {
      const blocked = await createUser({
        is_admin: true,
        can_use_internal_read_proxy: true,
        blocked_reason: 'manual block',
      });

      expect(await canCurrentUserUseInternalReadProxy(blocked.id)).toBe(false);
      expect(await canCurrentUserUseInternalReadProxy('missing-admin-user')).toBe(false);
    });
  });
});
