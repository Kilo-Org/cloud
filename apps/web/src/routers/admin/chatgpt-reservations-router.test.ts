import { and, eq } from 'drizzle-orm';
import {
  admin_action_audit_logs,
  blocked_openai_identities,
  passkey_credentials,
  session_step_up_proofs,
} from '@kilocode/db/schema';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { withAdminStepUpEnabled } from '@/tests/helpers/admin-network.helper';
import { isBlockedOpenAiIdentity } from '@/lib/user/blocked-openai-identities';

beforeEach(async () => {
  await cleanupDbForTest();
});

async function reserve(hmac: string, createdAt?: string) {
  const [row] = await db
    .insert(blocked_openai_identities)
    .values({ provider_account_hmac: hmac, created_at: createdAt })
    .returning({ reservationId: blocked_openai_identities.reservation_id });
  return row;
}

it('refuses non-admin lookup and release', async () => {
  const user = await insertTestUser({ is_admin: false });
  const caller = await createSessionCallerForUser(user.id);
  const input = await reserve('a'.repeat(64));
  await expect(caller.admin.chatGptReservations.lookup(input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(caller.admin.chatGptReservations.release(input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

it('looks up only the logged ID, audits release and protects a later reservation from stale requests', async () => {
  const admin = await insertTestUser({ is_admin: true });
  const caller = await createSessionCallerForUser(admin.id);
  const { lookup, release } = caller.admin.chatGptReservations;
  const hmac = 'b'.repeat(64);
  const input = await reserve(hmac, '2026-04-29 01:16:12.945+00');
  await expect(lookup({ reservationId: hmac })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(lookup(input)).resolves.toEqual({ ...input, createdAt: '2026-04-29T01:16:12.945Z' });
  await expect(release(input)).resolves.toEqual(input);
  await expect(lookup(input)).resolves.toBeNull();
  await expect(isBlockedOpenAiIdentity(hmac, admin.id)).resolves.toBe(false);
  const next = await reserve(hmac);
  await expect(release(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(lookup(next)).resolves.toMatchObject(next);
  const rows = await db
    .select({ target: admin_action_audit_logs.target_id, outcome: admin_action_audit_logs.outcome })
    .from(admin_action_audit_logs)
    .where(
      and(
        eq(admin_action_audit_logs.actor_id, admin.id),
        eq(admin_action_audit_logs.action, 'chatgpt.reservation.release')
      )
    );
  expect(rows).toEqual(
    expect.arrayContaining([
      { target: input.reservationId, outcome: 'success' },
      { target: input.reservationId, outcome: 'failure' },
    ])
  );
});

it('requires a single-use proof bound to the reservation being released', async () => {
  await withAdminStepUpEnabled(async () => {
    const admin = await insertTestUser({ is_admin: true });
    const webSessionId = crypto.randomUUID();
    const caller = await createSessionCallerForUser(admin.id, { webSessionId });
    const { release } = caller.admin.chatGptReservations;
    const first = await reserve('c'.repeat(64));
    const other = await reserve('d'.repeat(64));
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: admin.id,
        credential_id: crypto.randomUUID(),
        public_key: 'unused',
      })
      .returning({ id: passkey_credentials.id });
    await db.insert(session_step_up_proofs).values({
      kilo_user_id: admin.id,
      session_id_hash: hashWebSessionId(webSessionId),
      method: 'webauthn_uv',
      passkey_credential_id: credential.id,
      purpose: 'operation',
      action_binding_hash: hashStepUpBinding('sensitive_write', {
        surface: 'trpc',
        route: 'admin.chatGptReservations.release',
        method: 'mutation',
        target: { kind: 'none', id: first.reservationId },
      }),
      verified_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
    await expect(release(other)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(release(first)).resolves.toEqual(first);
    await expect(release(first)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
