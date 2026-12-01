import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  user_auth_provider,
  uts_guided_subject_reservations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import {
  guidedSubjectOwnedElsewhere,
  reserveGuidedSubjects,
  settleGuidedSubjectReservation,
  type GuidedProviderSubject,
} from './guided-subject-owner';

async function reserve(
  userId: string,
  attemptId: string,
  observations: readonly GuidedProviderSubject[]
) {
  const result = await reserveGuidedSubjects(userId, attemptId, observations, null, async () => ({
    ok: true,
  }));
  return typeof result === 'string' ? result : 'reserved';
}

async function expectBlockedBy(holderPid: number) {
  for (let i = 0; i < 200; i++) {
    const { rows } = await db.execute(sql`SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
      AND ${holderPid} = ANY(pg_blocking_pids(pid))`);
    if (rows.length > 0) return;
  }
  throw new Error('Competing subject writer did not wait for the primary lock');
}

it.each(['legacy', 'guided'] as const)(
  'orders the %s winner under the exact primary subject lock',
  async winner => {
    const moving = await insertTestUser();
    const other = await insertTestUser();
    const attemptId = randomUUID();
    const proof = {
      provider: 'anthropic',
      issuer: CLAUDE_OIDC_ISSUER,
      registration: 'shared-claude-fixture',
      subject: randomUUID(),
    } satisfies GuidedProviderSubject;
    const legacyKey = `${proof.issuer}#${proof.subject}`;
    const method = {
      provider: 'claude',
      provider_account_id: legacyKey,
      kilo_user_id: other.id,
      email: other.google_user_email,
      avatar_url: '',
    } as const;
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CLAUDE_SIGN_IN_CLIENT_ID: proof.registration,
    });
    try {
      await expect(
        db.transaction(tx => guidedSubjectOwnedElsewhere(tx, moving.id, proof))
      ).resolves.toBe(false);
      if (winner === 'legacy') {
        const written = Promise.withResolvers<number>();
        const commit = Promise.withResolvers<void>();
        const writing = db.transaction(async tx => {
          await tx.insert(user_auth_provider).values(method);
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          const backend = rows[0];
          if (!backend) throw new Error('Missing primary backend PID');
          written.resolve(backend.pid);
          await commit.promise;
        });
        const holderPid = await Promise.race([written.promise, writing]);
        if (holderPid === undefined) throw new Error('Missing holder');
        const reservation = reserve(moving.id, attemptId, [proof]);
        try {
          await expectBlockedBy(holderPid);
        } finally {
          commit.resolve();
          await writing;
        }
        await expect(reservation).resolves.toBe('conflict');
        expect(
          await db.query.uts_guided_subject_reservations.findFirst({
            where: eq(uts_guided_subject_reservations.kilo_user_id, moving.id),
          })
        ).toBeUndefined();
      } else {
        const neverDispatched = randomUUID();
        await expect(reserve(moving.id, neverDispatched, [proof])).resolves.toBe('reserved');
        await settleGuidedSubjectReservation(moving.id, neverDispatched, 'not_dispatched');
        const snapshotReady = Promise.withResolvers<void>();
        const insert = Promise.withResolvers<void>();
        const oldSnapshot = db.transaction(
          async tx => {
            await tx.execute(sql`SELECT 1 FROM user_auth_provider LIMIT 1`);
            snapshotReady.resolve();
            await insert.promise;
            await tx.insert(user_auth_provider).values(method);
          },
          { isolationLevel: 'repeatable read' }
        );
        const staleResult = expect(oldSnapshot).rejects.toMatchObject({ cause: { code: '40001' } });
        try {
          await Promise.race([snapshotReady.promise, oldSnapshot]);
          await expect(reserve(moving.id, attemptId, [proof])).resolves.toBe('reserved');
        } finally {
          insert.resolve();
          await staleResult;
        }
        await expect(
          db.transaction(tx => tx.insert(user_auth_provider).values(method))
        ).rejects.toMatchObject({
          cause: { code: '23505', constraint: 'uts_guided_subject_owner' },
        });
        await expect(reserve(moving.id, randomUUID(), [proof])).resolves.toBe('held');
        await settleGuidedSubjectReservation(moving.id, randomUUID(), 'not_dispatched');
        await expect(reserve(moving.id, attemptId, [proof])).resolves.toBe('reserved');
        await settleGuidedSubjectReservation(moving.id, attemptId, 'not_dispatched');
        await settleGuidedSubjectReservation(moving.id, attemptId, 'quarantined');
        await expect(reserve(other.id, randomUUID(), [proof])).resolves.toBe('conflict');
        await settleGuidedSubjectReservation(moving.id, attemptId, 'confirmed');
        await settleGuidedSubjectReservation(moving.id, attemptId, 'not_dispatched');
        expect(
          await db.query.uts_guided_subject_reservations.findFirst({
            where: eq(uts_guided_subject_reservations.kilo_user_id, moving.id),
          })
        ).toMatchObject({
          attempt_id: attemptId,
          dispatch_replayed: true,
          confirmed_at: expect.any(String),
          quarantined_at: null,
        });
      }
      const methods = await db
        .select({ owner: user_auth_provider.kilo_user_id })
        .from(user_auth_provider)
        .where(
          and(
            eq(user_auth_provider.provider, 'claude'),
            eq(user_auth_provider.provider_account_id, legacyKey)
          )
        );
      expect(methods).toEqual(winner === 'legacy' ? [{ owner: other.id }] : []);
      await expect(
        reserve(other.id, randomUUID(), [
          { ...proof, registration: 'different-fixture-registration' },
        ])
      ).resolves.toBe('reserved');
    } finally {
      jest.restoreAllMocks();
      await db
        .delete(uts_guided_subject_reservations)
        .where(
          eq(
            uts_guided_subject_reservations.subject_digest,
            sql`public.uts_guided_subject_digest('claude', ${legacyKey})`
          )
        );
      await db
        .delete(user_auth_provider)
        .where(eq(user_auth_provider.provider_account_id, legacyKey));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, moving.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, other.id));
    }
  }
);
