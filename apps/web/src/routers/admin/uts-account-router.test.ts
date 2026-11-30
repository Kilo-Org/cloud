import { rootRouter } from '@/routers/root-router';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  ALLOWED_ADMIN_ADDRESS,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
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

it('only admits a current superadmin browser session for the pinned account', async () => {
  const operator = await insertTestUser({ is_admin: true, is_super_admin: true });
  const admin = await insertTestUser({ is_admin: true });
  const canary = await insertTestUserAndGoogleAuth();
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
      const staff = await createSessionCallerForUser(operator.id, opts);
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

      await expect(staff.admin.utsAccount.importAccount({ userId: canary.id })).resolves.toEqual({
        outcome: 'imported',
      });
      expect(utsAccountOperator.importAccount).toHaveBeenCalledWith(
        expect.objectContaining({ app_user_id: canary.id })
      );
      await expect(staff.admin.utsAccount.checkAccount({ userId: canary.id })).resolves.toEqual({
        exists: true,
      });
    });
  } finally {
    process.env = previous;
  }
});
