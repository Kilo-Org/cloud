import { rootRouter } from '@/routers/root-router';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  ALLOWED_ADMIN_ADDRESS,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { and, eq } from 'drizzle-orm';
import { admin_action_audit_logs } from '@kilocode/db/schema';
import {
  setAdminAccessSinkForTest,
  type AdminAccessEvent,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import {
  setAdminActionSinkForTest,
  type AdminActionEvent,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { utsAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  utsAccountOperator: {
    importAccount: jest.fn(async () => ({ outcome: 'imported' })),
    checkAccount: jest.fn(async () => ({ exists: true })),
  },
}));

it('enforces the pinned account, preserves the durable audit, and redacts both telemetry sinks', async () => {
  const operator = await insertTestUser({
    is_admin: true,
    is_super_admin: true,
    google_user_email: 'uts-operator@example.test',
  });
  const admin = await insertTestUser({ is_admin: true });
  const canary = await insertTestUserAndGoogleAuth({
    google_user_email: 'owned.canary.fixture@gmail.com',
  });
  const previous = process.env;
  process.env = {
    ...previous,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_CANARY_ID: canary.id,
  };
  try {
    await withEnforcedAdminNetwork(async () => {
      const opts = { headers: ALLOWED_ADMIN_ADDRESS };
      const staff = createCallerFactory(rootRouter)({
        user: operator,
        credential: 'session',
        authViaToken: false,
        webSessionId: 'uts-import-fixture-session',
        webSessionPepper: operator.web_session_pepper,
        headersList: new Headers(ALLOWED_ADMIN_ADDRESS),
        ip: ALLOWED_ADMIN_ADDRESS['x-vercel-forwarded-for'],
      });
      const regularAdmin = await createSessionCallerForUser(admin.id, opts);
      const bearer = createCallerFactory(rootRouter)({
        user: operator,
        credential: 'human_bearer',
        authViaToken: true,
        headersList: new Headers(ALLOWED_ADMIN_ADDRESS),
      });
      await expect(
        regularAdmin.admin.utsAccount.importAccount({ userId: canary.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        bearer.admin.utsAccount.importAccount({ userId: canary.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        staff.admin.utsAccount.importAccount({ userId: operator.id })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(utsAccountOperator.importAccount).not.toHaveBeenCalled();

      const accessEvents: AdminAccessEvent[] = [];
      const actionEvents: AdminActionEvent[] = [];
      setAdminAccessSinkForTest(event => accessEvents.push(event));
      setAdminActionSinkForTest(event => actionEvents.push(event));
      await expect(staff.admin.utsAccount.importAccount({ userId: canary.id })).resolves.toEqual({
        outcome: 'imported',
      });
      expect(utsAccountOperator.importAccount).toHaveBeenCalledWith(
        expect.objectContaining({ app_user_id: canary.id })
      );
      await expect(staff.admin.utsAccount.checkAccount({ userId: canary.id })).resolves.toEqual({
        exists: true,
      });

      const [row] = await db
        .select({
          actorEmail: admin_action_audit_logs.actor_email,
          targetId: admin_action_audit_logs.target_id,
        })
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, operator.id),
            eq(admin_action_audit_logs.action, 'user.uts_account.import'),
            eq(admin_action_audit_logs.outcome, 'success')
          )
        );
      expect(row?.actorEmail).toBe(operator.google_user_email);
      expect(row?.targetId === canary.id).toBe(true);
      expect(accessEvents.map(({ route, email, ip }) => ({ route, email, ip }))).toEqual([
        { route: 'admin.utsAccount.importAccount', email: '[redacted]', ip: null },
        { route: 'admin.utsAccount.checkAccount', email: '[redacted]', ip: null },
      ]);
      expect(
        actionEvents.map(({ action, route, email, ip, persisted }) => ({
          action,
          route,
          email,
          ip,
          persisted,
        }))
      ).toEqual([
        {
          action: 'user.uts_account.import',
          route: 'admin.utsAccount.importAccount',
          email: '[redacted]',
          ip: null,
          persisted: true,
        },
      ]);
    });
  } finally {
    setAdminAccessSinkForTest(null);
    setAdminActionSinkForTest(null);
    process.env = previous;
  }
});
