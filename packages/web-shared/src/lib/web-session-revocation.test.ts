import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  isWebSessionCurrent,
  readWebSessionPepper,
  revokeWebSessions,
  webSessionEndConfirmed,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  kilocode_users,
  passkey_credentials,
  session_step_up_proofs,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';

describe('web session revocation', () => {
  afterEach(async () => {
    await db.delete(kilocode_users).where(sql`${kilocode_users.id} LIKE 'test-user-%'`);
  });

  async function insertProof(userId: string) {
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: userId,
        credential_id: `revocation-credential-${crypto.randomUUID()}`,
        public_key: 'unused',
      })
      .returning();
    const [proof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: userId,
        session_id_hash: hashWebSessionId('revocation-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credential!.id,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      })
      .returning();
    return proof!;
  }

  it('accepts legacy sessions while the user has no web session pepper', () => {
    expect(isWebSessionCurrent(undefined, { web_session_pepper: null })).toBe(true);
    expect(isWebSessionCurrent(null, { web_session_pepper: null })).toBe(true);
  });

  it('accepts only matching web session peppers once set', () => {
    expect(isWebSessionCurrent('pepper-2', { web_session_pepper: 'pepper-2' })).toBe(true);
    expect(isWebSessionCurrent('pepper-1', { web_session_pepper: 'pepper-2' })).toBe(false);
    expect(isWebSessionCurrent(undefined, { web_session_pepper: 'pepper-2' })).toBe(false);
    expect(isWebSessionCurrent(null, { web_session_pepper: 'pepper-2' })).toBe(false);
  });

  it('rotates web_session_pepper without rotating api_token_pepper', async () => {
    const user = await insertTestUser({ api_token_pepper: 'api-pepper' });

    await revokeWebSessions(user.id);

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });

    if (!updated) throw new Error('Expected test user to exist after revoking web sessions');

    expect(updated.web_session_pepper).toEqual(expect.any(String));
    expect(updated.web_session_pepper).not.toBe(user.web_session_pepper);
    expect(updated.api_token_pepper).toBe('api-pepper');
  });

  it('returns the signed-out account and a distinct rotation id per revocation, never the pepper', async () => {
    const user = await insertTestUser();

    const first = await revokeWebSessions(user.id);
    const second = await revokeWebSessions(user.id);
    const pepper = await readWebSessionPepper(user.id);

    expect(first?.user).toEqual({ id: user.id, google_user_email: user.google_user_email });
    expect(first?.rotationId).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.rotationId).not.toBe(first?.rotationId);
    expect(JSON.stringify(second)).not.toContain(String(pepper));
    await expect(revokeWebSessions(`test-user-missing-${user.id}`)).resolves.toBeNull();
  });

  it('reads the current pepper from the primary, null before one is set', async () => {
    const user = await insertTestUser({ web_session_pepper: 'before-revocation' });
    const neverRevoked = await insertTestUser({ web_session_pepper: null });

    expect(await readWebSessionPepper(user.id)).toBe('before-revocation');

    await revokeWebSessions(user.id);

    const rotated = await readWebSessionPepper(user.id);
    expect(rotated).not.toBeNull();
    expect(rotated).not.toBe('before-revocation');
    expect(await readWebSessionPepper(neverRevoked.id)).toBeNull();
  });

  it('revokes every live step-up proof in the same call', async () => {
    const user = await insertTestUser();
    const proof = await insertProof(user.id);

    await revokeWebSessions(user.id);

    const [stored] = await db
      .select()
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proof.id));
    expect(stored?.revoked_at).not.toBeNull();
    expect(stored?.revoked_reason).toBe('session_revoked');
  });

  it('can rotate web_session_pepper in a transaction', async () => {
    const user = await insertTestUser({ web_session_pepper: 'old-web-pepper' });

    await db.transaction(async tx => {
      await revokeWebSessions(user.id, tx);
    });

    const updated = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });

    if (!updated) throw new Error('Expected test user to exist after transactional revocation');

    expect(updated.web_session_pepper).toEqual(expect.any(String));
    expect(updated.web_session_pepper).not.toBe('old-web-pepper');
  });

  it('confirms the UTS end only once no live end operation is left', async () => {
    const saved = process.env.UTS_WEB_ACCOUNT_COPY;
    process.env.UTS_WEB_ACCOUNT_COPY = 'on';
    const user = await insertTestUser();
    try {
      // Nothing has queued an end for the account yet.
      expect(await webSessionEndConfirmed(user.id)).toBe(true);

      const [live] = await db
        .insert(uts_web_authority_outbox)
        .values({
          operation_id: crypto.randomUUID(),
          stream: 'user',
          subject: user.id,
          source_version: 1,
          kind: 'end-browser-sessions',
          body: { actor: `user:${user.id}`, reason: 'sign_out' },
        })
        .returning({ operation_id: uts_web_authority_outbox.operation_id });
      expect(await webSessionEndConfirmed(user.id)).toBe(false);

      // A dead operation can never be delivered, so it is not pending work.
      await db
        .update(uts_web_authority_outbox)
        .set({ dead_reason: 'invalid_event' })
        .where(eq(uts_web_authority_outbox.operation_id, live.operation_id));
      expect(await webSessionEndConfirmed(user.id)).toBe(true);
    } finally {
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id));
      if (saved === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
      else process.env.UTS_WEB_ACCOUNT_COPY = saved;
    }
  });
});
