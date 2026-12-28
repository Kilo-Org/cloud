import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cleanupExpiredWebSessionRevocations,
  cleanupExpiredWebSessionSignOutAttempts,
  hasWebSessionSignOutAttempt,
  isWebSessionCurrent,
  isWebSessionRevoked,
  readWebSessionPepper,
  revokeWebSessionById,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  kilocode_users,
  passkey_credentials,
  passkey_sign_in_tickets,
  session_step_up_proofs,
  uts_web_authority_versions,
  web_session_revoked_sessions,
  web_session_signout_attempts,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';

describe('web session revocation', () => {
  afterEach(async () => {
    await db
      .delete(web_session_signout_attempts)
      .where(sql`${web_session_signout_attempts.kilo_user_id} LIKE 'test-user-%'`);
    await db
      .delete(web_session_revoked_sessions)
      .where(sql`${web_session_revoked_sessions.kilo_user_id} LIKE 'test-user-%'`);
    await db
      .delete(passkey_sign_in_tickets)
      .where(sql`${passkey_sign_in_tickets.kilo_user_id} LIKE 'test-user-%'`);
    await db.delete(kilocode_users).where(sql`${kilocode_users.id} LIKE 'test-user-%'`);
  });

  it('revokes one session by id without rotating the pepper or touching other sessions', async () => {
    const user = await insertTestUser({ web_session_pepper: 'kept-pepper' });
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await expect(isWebSessionRevoked('local-session-a')).resolves.toBe(false);
    await revokeWebSessionById(user.id, 'local-session-a', expiresAt);
    // Idempotent: a retry revoking the same session keeps one row.
    await revokeWebSessionById(user.id, 'local-session-a', expiresAt);

    await expect(isWebSessionRevoked('local-session-a')).resolves.toBe(true);
    await expect(isWebSessionRevoked('local-session-b')).resolves.toBe(false);
    expect(await readWebSessionPepper(user.id)).toBe('kept-pepper');
    const rows = await db
      .select()
      .from(web_session_revoked_sessions)
      .where(eq(web_session_revoked_sessions.kilo_user_id, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.session_id_hash).toBe(hashWebSessionId('local-session-a'));
  });

  it('re-revoking only extends the expiry and holds the account-row lock in its transaction', async () => {
    const user = await insertTestUser();
    const earlier = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const later = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await db.transaction(async tx => {
      await revokeWebSessionById(user.id, 'extendable-session', earlier, tx);
      // The account row stays locked for the caller's transaction, the same
      // lock anonymization takes, so erasure cannot interleave before commit.
      await expect(
        db.execute(sql`SELECT id FROM kilocode_users WHERE id = ${user.id} FOR UPDATE NOWAIT`)
      ).rejects.toThrow();
    });

    await revokeWebSessionById(user.id, 'extendable-session', later);
    await revokeWebSessionById(user.id, 'extendable-session', earlier);

    const rows = await db
      .select()
      .from(web_session_revoked_sessions)
      .where(eq(web_session_revoked_sessions.kilo_user_id, user.id));
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0]!.expires_at).getTime()).toBe(later.getTime());
  });

  it('records no revocation for a soft-deleted account', async () => {
    const user = await insertTestUser({
      blocked_reason: createSoftDeletedBlockedReason(),
    });

    await revokeWebSessionById(
      user.id,
      'erased-session',
      new Date(Date.now() + 24 * 60 * 60 * 1000)
    );

    await expect(isWebSessionRevoked('erased-session')).resolves.toBe(false);
  });

  it('an expired revocation row refuses nothing and is cleaned up', async () => {
    const user = await insertTestUser();
    await revokeWebSessionById(user.id, 'expired-session', new Date(Date.now() - 1000));

    await expect(isWebSessionRevoked('expired-session')).resolves.toBe(false);
    await expect(cleanupExpiredWebSessionRevocations()).resolves.toBeGreaterThanOrEqual(1);
    const rows = await db
      .select()
      .from(web_session_revoked_sessions)
      .where(eq(web_session_revoked_sessions.kilo_user_id, user.id));
    expect(rows).toEqual([]);
  });

  it('cleans up sign-out attempt receipts only past the retention window in bounded batches', async () => {
    const user = await insertTestUser();
    const now = new Date();
    const oldCreatedAt = '2000-01-01T00:00:00.000Z';
    const recentCreatedAt = new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000).toISOString();
    await db.insert(web_session_signout_attempts).values([
      { kilo_user_id: user.id, attempt_key: 'retention-old-1', created_at: oldCreatedAt },
      { kilo_user_id: user.id, attempt_key: 'retention-old-2', created_at: oldCreatedAt },
      { kilo_user_id: user.id, attempt_key: 'retention-old-3', created_at: oldCreatedAt },
      { kilo_user_id: user.id, attempt_key: 'retention-recent', created_at: recentCreatedAt },
    ]);

    const firstSweep = await cleanupExpiredWebSessionSignOutAttempts({
      now,
      batchSize: 2,
      maxBatches: 1,
    });
    expect(firstSweep).toBe(2);

    const afterFirstSweep = await db
      .select({ attempt_key: web_session_signout_attempts.attempt_key })
      .from(web_session_signout_attempts)
      .where(eq(web_session_signout_attempts.kilo_user_id, user.id));
    expect(afterFirstSweep.map(row => row.attempt_key)).toContain('retention-recent');
    expect(
      afterFirstSweep.filter(row => row.attempt_key.startsWith('retention-old-'))
    ).toHaveLength(1);

    const secondSweep = await cleanupExpiredWebSessionSignOutAttempts({
      now,
      batchSize: 2,
      maxBatches: 10,
    });
    expect(secondSweep).toBeGreaterThanOrEqual(1);

    const finalRows = await db
      .select({ attempt_key: web_session_signout_attempts.attempt_key })
      .from(web_session_signout_attempts)
      .where(eq(web_session_signout_attempts.kilo_user_id, user.id));
    expect(finalRows.map(row => row.attempt_key)).toEqual(['retention-recent']);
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

  it('rotates once per attempt key, and a replay neither rotates nor revokes new proofs', async () => {
    const user = await insertTestUser({ web_session_pepper: 'before-attempt' });
    const attemptKey = 'mobile:attempt:00000000-0000-4000-8000-00000000000a';

    const first = await revokeWebSessions(user.id, undefined, { attemptKey });
    expect(first?.rotationId).toMatch(/^[0-9a-f]{64}$/);
    const rotated = await readWebSessionPepper(user.id);
    expect(rotated).not.toBe('before-attempt');

    // A session that signed in after the first response was lost owns a fresh proof.
    const proof = await insertProof(user.id);

    await expect(revokeWebSessions(user.id, undefined, { attemptKey })).resolves.toBeNull();
    expect(await readWebSessionPepper(user.id)).toBe(rotated);
    const [storedProof] = await db
      .select({ revokedAt: session_step_up_proofs.revoked_at })
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proof.id));
    expect(storedProof?.revokedAt).toBeNull();

    // A separate confirmation names a new key, so it rotates and revokes again.
    await expect(
      revokeWebSessions(user.id, undefined, { attemptKey: `${attemptKey}-second` })
    ).resolves.not.toBeNull();
    expect(await readWebSessionPepper(user.id)).not.toBe(rotated);
    await expect(
      revokeWebSessions(`test-user-missing-${user.id}`, undefined, { attemptKey })
    ).resolves.toBeNull();
  });

  it('does not revive an earlier attempt after a later attempt and a fresh sign-in', async () => {
    const user = await insertTestUser({ web_session_pepper: 'before-attempts' });
    const attemptA = 'mobile:attempt:00000000-0000-4000-8000-00000000000a';
    const attemptB = 'mobile:attempt:00000000-0000-4000-8000-00000000000b';

    await expect(
      revokeWebSessions(user.id, undefined, { attemptKey: attemptA })
    ).resolves.not.toBeNull();
    const pepperAfterA = await readWebSessionPepper(user.id);
    expect(pepperAfterA).not.toBe('before-attempts');
    // A second, independent confirmation rotates again even though A is already claimed.
    await expect(
      revokeWebSessions(user.id, undefined, { attemptKey: attemptB })
    ).resolves.not.toBeNull();
    const pepperAfterB = await readWebSessionPepper(user.id);
    expect(pepperAfterB).not.toBe(pepperAfterA);

    // A sign-in after B ends with the pepper B installed and owns a fresh proof.
    const proof = await insertProof(user.id);

    // A's response was lost and the client retries it. Its receipt from the first call still
    // holds, so the delayed retry neither rotates nor revokes the proof, and the caller sends no
    // second notice.
    await expect(
      revokeWebSessions(user.id, undefined, { attemptKey: attemptA })
    ).resolves.toBeNull();
    expect(await readWebSessionPepper(user.id)).toBe(pepperAfterB);
    const [storedProof] = await db
      .select({ revokedAt: session_step_up_proofs.revoked_at })
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proof.id));
    expect(storedProof?.revokedAt).toBeNull();

    // The retry claimed nothing either: only the two confirmations have receipts.
    const receipts = await db
      .select({ attemptKey: web_session_signout_attempts.attempt_key })
      .from(web_session_signout_attempts)
      .where(eq(web_session_signout_attempts.kilo_user_id, user.id));
    expect(receipts.map(receipt => receipt.attemptKey).sort()).toEqual([attemptA, attemptB]);
  });

  it('leaves a claimed receipt in place for a sign-out that names none', async () => {
    const user = await insertTestUser({ web_session_pepper: 'before-attempt' });
    const attemptKey = 'staff:admin:attempt:00000000-0000-4000-8000-00000000000a';

    await revokeWebSessions(user.id, undefined, { attemptKey });
    const afterAttempt = await readWebSessionPepper(user.id);
    // An older client cannot name a confirmation, but its rotation must not erase the receipt
    // that keeps a stale retry of the named confirmation from rotating again.
    await revokeWebSessions(user.id);
    expect(await readWebSessionPepper(user.id)).not.toBe(afterAttempt);

    const receipts = await db
      .select({ attemptKey: web_session_signout_attempts.attempt_key })
      .from(web_session_signout_attempts)
      .where(eq(web_session_signout_attempts.kilo_user_id, user.id));
    expect(receipts).toEqual([{ attemptKey }]);
    await expect(revokeWebSessions(user.id, undefined, { attemptKey })).resolves.toBeNull();
  });

  it('rotates the pepper of a hold-enrolled account without mutating its held authority row', async () => {
    const saved = process.env.UTS_BROWSER_SESSIONS;
    process.env.UTS_BROWSER_SESSIONS = 'on';
    // A copy-enabled deployment advances the authority version on an ordinary sign-out, but a
    // hold-enrolled row belongs to its prepared hold: only the local pepper may rotate.
    const user = await insertTestUser({ web_session_pepper: 'held-before' });
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 7,
      hold_required: true,
    });
    try {
      await expect(revokeWebSessions(user.id)).resolves.not.toBeNull();

      const updated = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(updated?.web_session_pepper).toEqual(expect.any(String));
      expect(updated?.web_session_pepper).not.toBe('held-before');
      const [version] = await db
        .select({
          sourceVersion: uts_web_authority_versions.source_version,
          lastInvalidatingVersion: uts_web_authority_versions.last_invalidating_version,
        })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, user.id));
      expect(version).toEqual({ sourceVersion: 7, lastInvalidatingVersion: null });
    } finally {
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, user.id));
      if (saved === undefined) delete process.env.UTS_BROWSER_SESSIONS;
      else process.env.UTS_BROWSER_SESSIONS = saved;
    }
  });

  it('reports recorded attempts and skips soft-deleted accounts without recreating receipts while allowing ordinary blocked accounts', async () => {
    const softDeleted = await insertTestUser({
      web_session_pepper: 'erased-pepper',
      blocked_reason: createSoftDeletedBlockedReason(),
    });
    const blocked = await insertTestUser({
      web_session_pepper: 'blocked-pepper',
      blocked_reason: 'abuse',
    });
    const erasedAttempt = 'mobile:attempt:00000000-0000-4000-8000-00000000000e';
    const blockedAttempt = 'mobile:attempt:00000000-0000-4000-8000-00000000000f';

    await expect(hasWebSessionSignOutAttempt(softDeleted.id, erasedAttempt)).resolves.toBe(false);
    await expect(
      revokeWebSessions(softDeleted.id, undefined, { attemptKey: erasedAttempt })
    ).resolves.toBeNull();
    expect(await readWebSessionPepper(softDeleted.id)).toBe('erased-pepper');
    await expect(hasWebSessionSignOutAttempt(softDeleted.id, erasedAttempt)).resolves.toBe(false);

    await expect(hasWebSessionSignOutAttempt(blocked.id, blockedAttempt)).resolves.toBe(false);
    await expect(
      revokeWebSessions(blocked.id, undefined, { attemptKey: blockedAttempt })
    ).resolves.not.toBeNull();
    expect(await readWebSessionPepper(blocked.id)).not.toBe('blocked-pepper');
    await expect(hasWebSessionSignOutAttempt(blocked.id, blockedAttempt)).resolves.toBe(true);
  });

  it.each([
    { label: 'non-copy db.transaction path', attemptKey: undefined, copyEnabled: false },
    { label: 'copy-enabled withWebAuthorityWriter path', attemptKey: undefined, copyEnabled: true },
    {
      label: 'transactional attemptKey path',
      attemptKey: 'web:signout:passkey-ticket-cleanup',
      copyEnabled: false,
    },
  ])(
    'deletes unconsumed passkey_sign_in_tickets on $label while keeping consumed and bystander tickets',
    async ({ attemptKey, copyEnabled }) => {
      const saved = {
        VERCEL: process.env.VERCEL,
        VERCEL_ENV: process.env.VERCEL_ENV,
        VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
      };
      try {
        if (copyEnabled) {
          delete process.env.VERCEL;
          delete process.env.VERCEL_ENV;
          delete process.env.VERCEL_TARGET_ENV;
        } else {
          process.env.VERCEL = '1';
          process.env.VERCEL_ENV = 'preview';
          process.env.VERCEL_TARGET_ENV = 'preview';
        }
        expect(webAccountCopyEnabled()).toBe(copyEnabled);
        const user = await insertTestUser({ web_session_pepper: 'pre-signout-pepper' });
        const bystander = await insertTestUser({ web_session_pepper: 'bystander-pepper' });
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        const unconsumedHash = `unconsumed-${user.id}`;
        const consumedHash = `consumed-${user.id}`;
        const bystanderHash = `bystander-${bystander.id}`;

        await db.insert(passkey_sign_in_tickets).values([
          {
            ticket_hash: unconsumedHash,
            kilo_user_id: user.id,
            expires_at: expiresAt,
            consumed_at: null,
          },
          {
            ticket_hash: consumedHash,
            kilo_user_id: user.id,
            expires_at: expiresAt,
            consumed_at: new Date().toISOString(),
          },
          {
            ticket_hash: bystanderHash,
            kilo_user_id: bystander.id,
            expires_at: expiresAt,
            consumed_at: null,
          },
        ]);

        await expect(
          revokeWebSessions(user.id, undefined, attemptKey ? { attemptKey } : undefined)
        ).resolves.not.toBeNull();

        const remaining = await db
          .select({ ticket_hash: passkey_sign_in_tickets.ticket_hash })
          .from(passkey_sign_in_tickets)
          .where(
            sql`${passkey_sign_in_tickets.ticket_hash} IN (${unconsumedHash}, ${consumedHash}, ${bystanderHash})`
          );
        expect(remaining.map(r => r.ticket_hash).sort()).toEqual(
          [bystanderHash, consumedHash].sort()
        );
      } finally {
        if (saved.VERCEL === undefined) delete process.env.VERCEL;
        else process.env.VERCEL = saved.VERCEL;
        if (saved.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
        else process.env.VERCEL_ENV = saved.VERCEL_ENV;
        if (saved.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
        else process.env.VERCEL_TARGET_ENV = saved.VERCEL_TARGET_ENV;
      }
    }
  );
});
