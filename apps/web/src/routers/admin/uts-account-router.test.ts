import { rootRouter } from '@/routers/root-router';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  ALLOWED_ADMIN_ADDRESS,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  admin_action_audit_logs,
  uts_account_import_outbox as outbox,
  uts_web_authority_versions as versions,
} from '@kilocode/db/schema';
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

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(async () => 'fixture-web'),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-operator'),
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

it('reconciles parked work only through an authenticated operator and reports committed outcomes', async () => {
  const operator = await insertTestUser({ is_admin: true, is_super_admin: true });
  const viewer = await insertTestUser({ is_admin: true });
  const { id: userId } = await insertTestUser();
  const receipt = {
    subject: userId,
    epoch: randomUUID(),
    sourceVersion: 1_790_000_000_001,
    snapshotDigest: 'a'.repeat(64),
    applied: true,
  };
  const subject = eq(outbox.user_id, userId);
  const parked = {
    status: 'conflict' as const,
    last_outcome: `dispatch:${receipt.epoch}:${receipt.sourceVersion}:${receipt.snapshotDigest}`,
    available_at: new Date(0),
  };
  const fetch = jest.spyOn(globalThis, 'fetch');
  try {
    await db.insert(outbox).values({ ...parked, user_id: userId, subject_key: randomUUID() });
    await withEnforcedAdminNetwork(async () => {
      const opts = { headers: ALLOWED_ADMIN_ADDRESS };
      const admin = await createSessionCallerForUser(viewer.id, opts);
      const staff = await createSessionCallerForUser(operator.id, opts);
      const reconcile = () => staff.admin.utsAccount.reconcileBulkImport({ userId });
      await expect(admin.admin.utsAccount.reconcileBulkImport({ userId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(fetch).not.toHaveBeenCalled();

      fetch.mockResolvedValueOnce(Response.json({ error: 'not_found' }, { status: 404 }));
      await expect(reconcile()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      for (const different of [
        { epoch: randomUUID() },
        { sourceVersion: receipt.sourceVersion + 1 },
        { snapshotDigest: 'b'.repeat(64) },
      ]) {
        fetch.mockResolvedValueOnce(
          Response.json({ kind: 'present', receipt: { ...receipt, ...different } })
        );
        await expect(reconcile()).resolves.toEqual({ outcome: 'mismatch' });
      }
      expect(await db.select().from(outbox).where(subject)).toMatchObject([parked]);

      fetch.mockImplementationOnce(async () => {
        await db
          .update(outbox)
          .set({ last_outcome: 'reconciled_retry', status: 'pending' })
          .where(subject);
        return Response.json({ kind: 'present', receipt });
      });
      await expect(reconcile()).resolves.toEqual({ outcome: 'changed' });
      await expect(reconcile()).resolves.toEqual({ outcome: 'not_parked' });

      await db.update(outbox).set(parked).where(subject);
      fetch.mockResolvedValueOnce(Response.json({ kind: 'present', receipt }));
      await expect(reconcile()).resolves.toEqual({ outcome: 'completed' });
      expect(await db.select().from(outbox).where(subject)).toMatchObject([
        { status: 'completed', last_outcome: 'reconciled', claim_id: null },
      ]);

      await db.update(outbox).set(parked).where(subject);
      fetch.mockImplementationOnce(async () => {
        await db
          .insert(versions)
          .values({ stream: 'user', subject: userId, source_version: receipt.sourceVersion + 1 });
        return Response.json({ kind: 'present', receipt });
      });
      await expect(reconcile()).resolves.toEqual({ outcome: 'authority_reconciliation_required' });
      expect(await db.select().from(outbox).where(subject)).toMatchObject([
        { status: 'completed', last_outcome: 'authority_reconciliation_required' },
      ]);

      await db
        .update(outbox)
        .set({ ...parked, status: 'pending', claim_id: randomUUID(), signaled_during_claim: true })
        .where(subject);
      fetch.mockResolvedValueOnce(Response.json({ kind: 'absent' }));
      await expect(reconcile()).resolves.toEqual({ outcome: 'requeued' });
      expect(await db.select().from(outbox).where(subject)).toMatchObject([
        {
          status: 'pending',
          last_outcome: 'reconciled_retry',
          claim_id: null,
          signaled_during_claim: false,
        },
      ]);
    });
  } finally {
    fetch.mockRestore();
    await db.delete(outbox).where(subject);
    await db.delete(versions).where(eq(versions.subject, userId));
  }
});
