import { rootRouter } from '@/routers/root-router';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  ALLOWED_ADMIN_ADDRESS,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { and, eq } from 'drizzle-orm';
import {
  admin_action_audit_logs,
  passkey_credentials,
  session_step_up_proofs,
} from '@kilocode/db/schema';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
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
    retireAccount: jest.fn(),
  },
}));

const UTS_ONLY_ACCOUNT = 'uts_abcdefghijklmnopqrstuvwxyz';

async function superadminCaller() {
  const operator = await insertTestUser({ is_admin: true, is_super_admin: true });
  const caller = createCallerFactory(rootRouter)({
    user: operator,
    credential: 'session',
    authViaToken: false,
    webSessionId: 'uts-retire-fixture-session',
    webSessionPepper: operator.web_session_pepper,
    headersList: new Headers(ALLOWED_ADMIN_ADDRESS),
    ip: ALLOWED_ADMIN_ADDRESS['x-vercel-forwarded-for'],
  });
  return { operator, caller };
}

describe('retireUtsOnlyAccount', () => {
  const retireAccount = jest.mocked(utsAccountOperator.retireAccount);
  beforeEach(() => retireAccount.mockReset());

  it('refuses a Web account id and a caller who is not a superadmin, without calling UTS', async () => {
    const admin = await insertTestUser({ is_admin: true });
    await withEnforcedAdminNetwork(async () => {
      const { operator, caller } = await superadminCaller();
      const regularAdmin = await createSessionCallerForUser(admin.id, {
        headers: ALLOWED_ADMIN_ADDRESS,
      });
      await expect(
        caller.admin.utsAccount.retireUtsOnlyAccount({ userId: operator.id })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.admin.utsAccount.retireUtsOnlyAccount({ userId: `${UTS_ONLY_ACCOUNT}a` })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        regularAdmin.admin.utsAccount.retireUtsOnlyAccount({ userId: UTS_ONLY_ACCOUNT })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    expect(retireAccount).not.toHaveBeenCalled();
  });

  it('refuses an id in the UTS form that names a Web account, without calling UTS', async () => {
    const base32 = 'abcdefghijklmnopqrstuvwxyz234567';
    const id = `uts_${Array.from(crypto.getRandomValues(new Uint8Array(26)), byte => base32[byte % 32]).join('')}`;
    await insertTestUser({ id });
    await withEnforcedAdminNetwork(async () => {
      const { caller } = await superadminCaller();
      await expect(
        caller.admin.utsAccount.retireUtsOnlyAccount({ userId: id })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });
    expect(retireAccount).not.toHaveBeenCalled();
  });

  it.each([
    [{ outcome: 'applied' as const }, { outcome: 'applied' }],
    [{ outcome: 'already_applied' as const }, { outcome: 'already_applied' }],
    [{ outcome: 'no_subject' as const }, { outcome: 'no_subject' }],
  ])('answers UTS outcome %j as success', async (result, answer) => {
    retireAccount.mockResolvedValueOnce(result);
    await withEnforcedAdminNetwork(async () => {
      const { operator, caller } = await superadminCaller();
      await expect(
        caller.admin.utsAccount.retireUtsOnlyAccount({ userId: UTS_ONLY_ACCOUNT })
      ).resolves.toEqual(answer);
      expect(retireAccount).toHaveBeenCalledWith(UTS_ONLY_ACCOUNT, `admin:${operator.id}`);
    });
  });

  it.each([
    [{ outcome: 'refused' as const, error: 'reason_not_allowed' as const }, 'CONFLICT'],
    [{ outcome: 'unavailable' as const }, 'SERVICE_UNAVAILABLE'],
  ])('never reports success for UTS outcome %j', async (result, code) => {
    retireAccount.mockResolvedValueOnce(result);
    await withEnforcedAdminNetwork(async () => {
      const { caller } = await superadminCaller();
      await expect(
        caller.admin.utsAccount.retireUtsOnlyAccount({ userId: UTS_ONLY_ACCOUNT })
      ).rejects.toMatchObject({ code });
    });
  });

  it('writes a durable audit row that names the retired account', async () => {
    retireAccount.mockResolvedValueOnce({ outcome: 'applied' });
    await withEnforcedAdminNetwork(async () => {
      const { operator, caller } = await superadminCaller();
      await caller.admin.utsAccount.retireUtsOnlyAccount({ userId: UTS_ONLY_ACCOUNT });
      const rows = await db
        .select({
          actorEmail: admin_action_audit_logs.actor_email,
          targetId: admin_action_audit_logs.target_id,
        })
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.actor_id, operator.id),
            eq(admin_action_audit_logs.action, 'user.uts_account.retire'),
            eq(admin_action_audit_logs.outcome, 'success')
          )
        );
      expect(rows).toEqual([
        { actorEmail: operator.google_user_email, targetId: UTS_ONLY_ACCOUNT },
      ]);
    });
  });
});

/**
 * A live session proof satisfies `checkAccount` (platform_read), and one
 * operation proof per `importAccount` target satisfies the sensitive_write
 * binding: the guard consumes the proof for the exact account it names.
 */
async function insertUtsImportStepUpProofs(
  operatorId: string,
  sessionId: string,
  importUserIds: readonly string[]
): Promise<void> {
  const [credential] = await db
    .insert(passkey_credentials)
    .values({
      kilo_user_id: operatorId,
      credential_id: `uts-import-${crypto.randomUUID()}`,
      public_key: 'unused',
    })
    .returning({ id: passkey_credentials.id });
  if (!credential) throw new Error('Passkey credential insert returned no row');
  const now = new Date();
  const proofs: (typeof session_step_up_proofs.$inferInsert)[] = [
    {
      kilo_user_id: operatorId,
      session_id_hash: hashWebSessionId(sessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credential.id,
      purpose: 'session',
      verified_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 15 * 60_000).toISOString(),
    },
    ...importUserIds.map(userId => ({
      kilo_user_id: operatorId,
      session_id_hash: hashWebSessionId(sessionId),
      method: 'webauthn_uv' as const,
      passkey_credential_id: credential.id,
      purpose: 'operation' as const,
      action_binding_hash: hashStepUpBinding('sensitive_write', {
        surface: 'trpc',
        route: 'admin.utsAccount.importAccount',
        method: 'mutation',
        target: { kind: 'user' as const, id: userId },
      }),
      verified_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 5 * 60_000).toISOString(),
    })),
  ];
  await db.insert(session_step_up_proofs).values(proofs);
}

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
      await insertUtsImportStepUpProofs(operator.id, 'uts-import-fixture-session', [
        operator.id,
        canary.id,
      ]);
      // The non-superadmin admin passes its own step-up, so the refusal it gets
      // is the chained superadmin check, not a missing proof.
      await insertUtsImportStepUpProofs(admin.id, 'test-web-session', [canary.id]);
      await expect(
        regularAdmin.admin.utsAccount.importAccount({ userId: canary.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Superadmin access required',
      });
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
