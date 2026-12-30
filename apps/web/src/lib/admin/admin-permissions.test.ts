import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  canCurrentUserExportApiRequestLogs,
  canCurrentUserUseInternalReadProxy,
  canCurrentUserViewSessions,
  getCurrentKFactoryAccessState,
  isCurrentUserAdmin,
  isCurrentUserSuperadmin,
  userCanAccessKFactory,
  userCanExportApiRequestLogs,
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
    [{ is_admin: false, can_use_internal_read_proxy: false }, false],
    [{ is_admin: false, can_use_internal_read_proxy: true }, false],
    [{ is_admin: true, can_use_internal_read_proxy: false }, false],
    [{ is_admin: true, can_use_internal_read_proxy: true }, true],
  ] as const)('evaluates internal read proxy user state %#', (permissions, expected) => {
    expect(userCanUseInternalReadProxy(defineTestUser(permissions))).toBe(expected);
  });

  it('allows explicit KFactory access without platform admin access', () => {
    expect(userCanAccessKFactory({ can_access_factory: false })).toBe(false);
    expect(userCanAccessKFactory({ can_access_factory: true })).toBe(true);
    expect(
      userCanAccessKFactory(defineTestUser({ is_admin: false, can_access_factory: true }))
    ).toBe(true);
    expect(userCanAccessKFactory(defineTestUser({ is_admin: true, is_super_admin: true }))).toBe(
      false
    );
  });

  it('enforces every subordinate permission database invariant', async () => {
    await expect(insertTestUser({ is_admin: false, is_super_admin: true })).rejects.toThrow();
    await expect(insertTestUser({ is_admin: false, can_view_sessions: true })).rejects.toThrow();
    await expect(
      insertTestUser({ is_admin: false, can_export_api_request_logs: true })
    ).rejects.toThrow();

    const nonAdmin = await insertTestUser({ is_admin: false, can_access_factory: true });
    expect(nonAdmin.can_access_factory).toBe(true);

    const admin = await insertTestUser({
      is_admin: true,
      is_super_admin: true,
      can_view_sessions: true,
      can_manage_credits: true,
      can_export_api_request_logs: true,
      can_use_internal_read_proxy: true,
      can_access_factory: true,
    });

    await expect(
      db.update(kilocode_users).set({ is_admin: false }).where(eq(kilocode_users.id, admin.id))
    ).rejects.toThrow();

    const [demoted] = await db
      .update(kilocode_users)
      .set({
        is_admin: false,
        is_super_admin: false,
        can_view_sessions: false,
        can_manage_credits: false,
        can_export_api_request_logs: false,
        can_use_internal_read_proxy: false,
      })
      .where(eq(kilocode_users.id, admin.id))
      .returning();
    expect(demoted?.can_access_factory).toBe(true);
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

    it('rejects a rotated or invalidated web session when a pepper is supplied', async () => {
      const exporter = await createUser({
        is_admin: true,
        can_export_api_request_logs: true,
        web_session_pepper: 'current-session-pepper',
      });

      expect(
        await canCurrentUserExportApiRequestLogs(exporter.id, {
          webSessionPepper: 'current-session-pepper',
        })
      ).toBe(true);
      expect(
        await canCurrentUserExportApiRequestLogs(exporter.id, {
          webSessionPepper: 'rotated-session-pepper',
        })
      ).toBe(false);
      expect(
        await canCurrentUserExportApiRequestLogs(exporter.id, { webSessionPepper: null })
      ).toBe(false);
    });
  });

  describe('isCurrentUserAdmin and isCurrentUserSuperadmin', () => {
    const createdUserIds: string[] = [];

    afterEach(async () => {
      if (createdUserIds.length > 0) {
        await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
      }
      createdUserIds.length = 0;
    });

    it('checks the primary role and web session validity', async () => {
      const superadmin = await insertTestUser({
        is_admin: true,
        is_super_admin: true,
        web_session_pepper: 'current-session-pepper',
      });
      const admin = await insertTestUser({ is_admin: true });
      createdUserIds.push(superadmin.id, admin.id);

      expect(await isCurrentUserAdmin(admin.id)).toBe(true);
      expect(await isCurrentUserSuperadmin(admin.id)).toBe(false);
      expect(
        await isCurrentUserSuperadmin(superadmin.id, {
          webSessionPepper: 'current-session-pepper',
        })
      ).toBe(true);
      expect(
        await isCurrentUserSuperadmin(superadmin.id, {
          webSessionPepper: 'rotated-session-pepper',
        })
      ).toBe(false);
      expect(await isCurrentUserAdmin('missing-admin-user')).toBe(false);
    });
  });

  describe('getCurrentKFactoryAccessState', () => {
    const createdUserIds: string[] = [];

    async function createUser(overrides: Parameters<typeof insertTestUser>[0]) {
      const user = await insertTestUser(overrides);
      createdUserIds.push(user.id);
      return user;
    }

    afterEach(async () => {
      if (createdUserIds.length > 0) {
        await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
      }
      createdUserIds.length = 0;
    });

    it('allows a non-admin with KFactory access and reports Personal account flag', async () => {
      const enabled = await createUser({
        is_admin: false,
        can_access_factory: true,
        personal_account_disabled: false,
      });
      const disabled = await createUser({
        is_admin: false,
        can_access_factory: true,
        personal_account_disabled: true,
      });

      expect(await getCurrentKFactoryAccessState(enabled.id)).toEqual({
        status: 'allowed',
        personalAccountDisabled: false,
      });
      expect(await getCurrentKFactoryAccessState(disabled.id)).toEqual({
        status: 'allowed',
        personalAccountDisabled: true,
      });
    });

    it('denies users without KFactory access, including superadmins', async () => {
      const nonAdmin = await createUser({ is_admin: false, can_access_factory: false });
      const superadmin = await createUser({
        is_admin: true,
        is_super_admin: true,
        can_access_factory: false,
      });

      expect(await getCurrentKFactoryAccessState(nonAdmin.id)).toEqual({ status: 'denied' });
      expect(await getCurrentKFactoryAccessState(superadmin.id)).toEqual({ status: 'denied' });
    });

    it('denies a missing user', async () => {
      expect(await getCurrentKFactoryAccessState('missing-kfactory-user')).toEqual({
        status: 'denied',
      });
    });

    it('denies a KFactory user with a blocked reason or block timestamp', async () => {
      const blockedByReason = await createUser({
        is_admin: false,
        can_access_factory: true,
        blocked_reason: 'manual block',
        blocked_at: null,
      });
      const blockedByTimestamp = await createUser({
        is_admin: false,
        can_access_factory: true,
        blocked_reason: null,
        blocked_at: '2026-01-15T12:00:00.000Z',
      });

      expect(await getCurrentKFactoryAccessState(blockedByReason.id)).toEqual({ status: 'denied' });
      expect(await getCurrentKFactoryAccessState(blockedByTimestamp.id)).toEqual({
        status: 'denied',
      });
    });

    it('reads live database state across sequential calls', async () => {
      const user = await createUser({
        is_admin: false,
        can_access_factory: true,
        personal_account_disabled: false,
      });

      expect(await getCurrentKFactoryAccessState(user.id)).toEqual({
        status: 'allowed',
        personalAccountDisabled: false,
      });

      await db
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, user.id));
      expect(await getCurrentKFactoryAccessState(user.id)).toEqual({ status: 'denied' });

      await db
        .update(kilocode_users)
        .set({ can_access_factory: true })
        .where(eq(kilocode_users.id, user.id));
      expect(await getCurrentKFactoryAccessState(user.id)).toEqual({
        status: 'allowed',
        personalAccountDisabled: false,
      });

      await db
        .update(kilocode_users)
        .set({ personal_account_disabled: true })
        .where(eq(kilocode_users.id, user.id));
      expect(await getCurrentKFactoryAccessState(user.id)).toEqual({
        status: 'allowed',
        personalAccountDisabled: true,
      });

      await db
        .update(kilocode_users)
        .set({ personal_account_disabled: false })
        .where(eq(kilocode_users.id, user.id));
      expect(await getCurrentKFactoryAccessState(user.id)).toEqual({
        status: 'allowed',
        personalAccountDisabled: false,
      });

      await db
        .update(kilocode_users)
        .set({ blocked_reason: 'manual block' })
        .where(eq(kilocode_users.id, user.id));
      expect(await getCurrentKFactoryAccessState(user.id)).toEqual({ status: 'denied' });

      await db
        .update(kilocode_users)
        .set({ blocked_reason: null, blocked_at: '2026-01-15T12:00:00.000Z' })
        .where(eq(kilocode_users.id, user.id));
      expect(await getCurrentKFactoryAccessState(user.id)).toEqual({ status: 'denied' });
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
      const logExporter = await createUser({ is_admin: true, can_export_api_request_logs: true });

      expect(await canCurrentUserUseInternalReadProxy(proxyUser.id)).toBe(true);
      expect(await canCurrentUserUseInternalReadProxy(logExporter.id)).toBe(false);
      expect(await canCurrentUserExportApiRequestLogs(proxyUser.id)).toBe(false);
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
