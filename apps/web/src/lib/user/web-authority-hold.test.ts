import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db, pool, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createWebAuthorityHoldTransport,
  drainWebAuthorityHold,
  runHeldWebAuthorityMutation,
  type WebAuthorityHoldTransport,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  armWebAuthoritySenderFence,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  renewWebAuthorityReadiness,
  withWebAuthorityReadiness,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import { blockUser } from './block';

const flags = {
  outbox: process.env.UTS_WEB_AUTHORITY_OUTBOX,
  scrub: process.env.UTS_WEB_AUTHORITY_SCRUB,
  hold: process.env.UTS_WEB_AUTHORITY_HOLD,
};
const digest = 'b'.repeat(64);
const actor = 'system:fixture';
const effects = [
  { kind: 'revoke', body: { actor, reason: 'account_reset' } },
  { kind: 'end-browser-sessions', body: { actor, reason: 'staff_signout' } },
] as const;
let fixture: string | undefined;

async function setup() {
  process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
  const user = await insertTestUser();
  fixture = user.id;
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject: user.id, source_version: 40, hold_required: true });
  return user.id;
}

async function mutationState(subject: string) {
  const [row] = await db
    .select({ reason: kilocode_users.blocked_reason })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, subject));
  return row?.reason;
}

async function expireLease(subject: string) {
  await db
    .update(uts_web_authority_intents)
    .set({ due_at: sql`clock_timestamp()` })
    .where(eq(uts_web_authority_intents.subject, subject));
}

function mutationFor(subject: string) {
  return {
    subject,
    async plan() {
      return { mutation: ['synthetic-reset', subject], effects };
    },
    async apply(tx: DrizzleTransaction) {
      await tx
        .update(kilocode_users)
        .set({ blocked_reason: 'synthetic-recovery' })
        .where(eq(kilocode_users.id, subject));
      return { value: 'done', effects };
    },
  };
}

afterEach(async () => {
  if (flags.outbox === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
  else process.env.UTS_WEB_AUTHORITY_OUTBOX = flags.outbox;
  if (flags.scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
  else process.env.UTS_WEB_AUTHORITY_SCRUB = flags.scrub;
  if (flags.hold === undefined) delete process.env.UTS_WEB_AUTHORITY_HOLD;
  else process.env.UTS_WEB_AUTHORITY_HOLD = flags.hold;
  if (fixture) {
    await db.delete(uts_web_authority_outbox).where(eq(uts_web_authority_outbox.subject, fixture));
    await db
      .delete(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.subject, fixture));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, fixture));
    fixture = undefined;
  }
});

const noRecoveryTransport = {
  async cancel() {
    throw new Error('Unexpected cancellation request');
  },
  async prepareChunk() {
    throw new Error('Unexpected chunk request');
  },
} satisfies Pick<WebAuthorityHoldTransport, 'cancel' | 'prepareChunk'>;

it('commits the unconfirmed-mailbox marker with the held primary address move', async () => {
  const subject = await setup();
  const address = `${randomUUID()}@example.test`;
  const effects = [
    { kind: 'email', body: { actor, primary_email: address, move: { kind: 'unconfirmed' } } },
  ] as const;
  await expect(
    runHeldWebAuthorityMutation(
      {
        subject,
        async plan() {
          return { mutation: ['synthetic-mailbox-move', subject], effects };
        },
        async apply(tx) {
          await tx
            .update(kilocode_users)
            .set({ google_user_email: address })
            .where(eq(kilocode_users.id, subject));
          return { value: 'changed', effects };
        },
      },
      {
        ...noRecoveryTransport,
        ready: async () => true,
        command: async (action, request) => ({
          outcome: action === 'prepare' ? 'prepared' : 'committed',
          intent_id: request.intent_id,
          batch_digest: digest,
          applied_count: 0,
        }),
        effect: async () => true,
      }
    )
  ).resolves.toBe('changed');
  const state = () =>
    db
      .select({
        email: kilocode_users.google_user_email,
        pending: uts_web_authority_versions.mailbox_unconfirmed,
        version: uts_web_authority_versions.source_version,
      })
      .from(kilocode_users)
      .innerJoin(
        uts_web_authority_versions,
        eq(kilocode_users.id, uts_web_authority_versions.subject)
      )
      .where(eq(kilocode_users.id, subject));
  const unsettled = [{ email: address, pending: true, version: 41 }];
  await expect(state()).resolves.toEqual(unsettled);
  await db
    .update(uts_web_authority_versions)
    .set({ mailbox_unconfirmed: false })
    .where(eq(uts_web_authority_versions.subject, subject));
  const backfill = readFileSync(
    resolve('../../packages/db/src/migrations/0431_uts_web_account_copy.sql'),
    'utf8'
  )
    .split('--> statement-breakpoint')
    .at(-1);
  if (backfill === undefined) throw new Error('Pending mailbox backfill is missing');
  await db.execute(sql.raw(backfill));
  await expect(state()).resolves.toEqual(unsettled);
});

describe('durable Web authority hold', () => {
  it('does not run with defaults off', async () => {
    delete process.env.UTS_WEB_AUTHORITY_HOLD;
    await expect(drainWebAuthorityHold()).resolves.toBe('disabled');
  });

  it('refuses a stale heartbeat before reserving or touching the account', async () => {
    const subject = await setup();
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => false,
      command: async () => {
        throw new Error('stale heartbeat must not prepare');
      },
      effect: async () => {
        throw new Error('stale heartbeat must not send effects');
      },
    };
    await expect(runHeldWebAuthorityMutation(mutationFor(subject), transport)).rejects.toThrow(
      'Try again shortly'
    );
    expect(await mutationState(subject)).toBeNull();
    expect(
      await db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).toEqual([]);
  });

  it('resumes only the remaining exact effects and verifies the final matching receipt', async () => {
    const subject = await setup();
    let applied = 0;
    let mayFinish = false;
    let finalReceiptMatches = false;
    let prepared:
      | { effects: readonly { body: { source_version: number; operation_id: string } }[] }
      | undefined;
    const attempts: string[] = [];
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => true,
      async command(action, request) {
        if (action === 'prepare' && 'effects' in request) {
          expect(await mutationState(subject)).toBeNull();
          prepared = request;
        }
        if (action === 'commit') expect(applied).toBe(2);
        return {
          outcome: action === 'commit' ? 'committed' : 'prepared',
          intent_id: request.intent_id,
          batch_digest: action === 'commit' && !finalReceiptMatches ? 'a'.repeat(64) : digest,
          applied_count: applied,
        };
      },
      async effect(effect) {
        expect(await mutationState(subject)).toBe('synthetic-recovery');
        attempts.push(effect.body.operation_id);
        if (applied === 1 && !mayFinish) return false;
        applied++;
        return true;
      },
    };
    await expect(runHeldWebAuthorityMutation(mutationFor(subject), transport)).resolves.toBe(
      'done'
    );
    expect(prepared?.effects.map(effect => effect.body.source_version)).toEqual([41, 42]);
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('failed');
    await expireLease(subject);
    mayFinish = true;
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('failed');
    await expect(
      db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).resolves.toMatchObject([{ phase: 'committed' }]);
    await expireLease(subject);
    finalReceiptMatches = true;
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('committed');
    expect(attempts).toEqual([
      prepared?.effects[0]?.body.operation_id,
      prepared?.effects[1]?.body.operation_id,
      prepared?.effects[1]?.body.operation_id,
    ]);
  });

  it('aborts a possibly prepared intent only after revoking the foreground lease', async () => {
    const subject = await setup();
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => true,
      async command(action) {
        expect(action).toBe('prepare');
        return null;
      },
      async cancel(request) {
        const [intent] = await db
          .select()
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, subject));
        expect(intent?.phase).toBe('aborted');
        expect(await mutationState(subject)).toBeNull();
        return {
          outcome: 'aborted',
          ...request,
          batch_digest: digest,
          applied_count: 0,
        };
      },
      async effect() {
        throw new Error('aborted source mutation must never send an effect');
      },
    };
    await expect(runHeldWebAuthorityMutation(mutationFor(subject), transport)).rejects.toThrow(
      'Try again shortly'
    );
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('idle');
    await expireLease(subject);
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('aborted');
  });

  it('rolls back the source change if the actual effect list differs', async () => {
    const subject = await setup();
    const expected = mutationFor(subject);
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => true,
      async command(_, request) {
        return {
          outcome: 'prepared',
          intent_id: request.intent_id,
          batch_digest: digest,
          applied_count: 0,
        };
      },
      async effect() {
        throw new Error('Uncommitted source mutation must never send an effect');
      },
    };
    await expect(
      runHeldWebAuthorityMutation(
        {
          ...expected,
          async apply(tx) {
            const { value } = await expected.apply(tx);
            return { value, effects: [] };
          },
        },
        transport
      )
    ).rejects.toThrow('effects do not match');
    expect(await mutationState(subject)).toBeNull();
    await expect(
      db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).resolves.toMatchObject([{ phase: 'prepared' }]);
  });

  it('rolls back unprepared nested legacy mutations for an enrolled subject', async () => {
    const subject = await setup();
    await expect(
      withWebAuthorityWriter(tx =>
        blockUser({ kiloUserId: subject, reason: 'synthetic-block', dbOrTx: tx })
      )
    ).rejects.toThrow('no prepared hold');
    expect(await mutationState(subject)).toBeNull();
  });

  it('replays an effect the receiver applied but never acknowledged after a feed failure', async () => {
    const subject = await setup();
    let receiverApplied = 0;
    const attempts: string[] = [];
    let prepared:
      | { effects: readonly { body: { operation_id: string; source_version: number } }[] }
      | undefined;
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => true,
      async command(action, request) {
        if (action === 'prepare' && 'effects' in request) {
          prepared = request;
          return {
            outcome: 'prepared',
            intent_id: request.intent_id,
            batch_digest: digest,
            applied_count: 0,
          };
        }
        return {
          outcome: action === 'commit' ? 'committed' : 'prepared',
          intent_id: request.intent_id,
          batch_digest: digest,
          applied_count: receiverApplied,
        } as const;
      },
      async effect(effect) {
        attempts.push(effect.body.operation_id);
        const position = effect.body.source_version - 40;
        if (position <= receiverApplied) return true;
        if (position === receiverApplied + 1) {
          // The receiver commits the effect, then fails to publish its feed.
          receiverApplied = position;
          return position !== 2;
        }
        throw new Error('effects are replayed in order');
      },
    };
    await expect(runHeldWebAuthorityMutation(mutationFor(subject), transport)).resolves.toBe(
      'done'
    );
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('failed');
    expect(receiverApplied).toBe(2);
    await expireLease(subject);
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('committed');
    // Skip the acknowledged prefix but retry the exact second operation, even
    // though the receiver already reported it applied.
    expect(attempts).toEqual([
      prepared?.effects[0]?.body.operation_id,
      prepared?.effects[1]?.body.operation_id,
      prepared?.effects[1]?.body.operation_id,
    ]);
  });

  it('keeps custody of an ambiguous provider write instead of aborting it', async () => {
    const subject = await setup();
    let sawCustody = false;
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => true,
      async command(action, request) {
        if (action === 'prepare' || action === 'status') {
          return {
            outcome: 'prepared',
            intent_id: request.intent_id,
            batch_digest: digest,
            applied_count: 0,
          };
        }
        throw new Error('an ambiguous provider write must never be aborted');
      },
      async effect() {
        throw new Error('no effect may be sent before the source commit');
      },
    };
    const mutation = mutationFor(subject);
    await expect(
      runHeldWebAuthorityMutation(
        {
          ...mutation,
          async beforeApply() {
            const [intent] = await db
              .select()
              .from(uts_web_authority_intents)
              .where(eq(uts_web_authority_intents.subject, subject));
            sawCustody = intent?.recovery_required === true;
            throw new Error('synthetic lost provider response');
          },
        },
        transport
      )
    ).rejects.toThrow('Try again shortly');
    // Custody was recorded before the irreversible provider call.
    expect(sawCustody).toBe(true);
    await expireLease(subject);
    await expect(drainWebAuthorityHold(transport)).resolves.toBe(
      'external_reconciliation_required'
    );
    await expect(
      db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).resolves.toMatchObject([{ phase: 'prepared', recovery_required: true }]);
    expect(await mutationState(subject)).toBeNull();
    const [original] = await db
      .select()
      .from(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.subject, subject));
    const retry = jest.fn(async () => undefined);
    await expect(
      drainWebAuthorityHold(transport, async id => {
        await runHeldWebAuthorityMutation({ ...mutationFor(id), beforeApply: retry }, transport);
      })
    ).resolves.toBe('pending');
    expect(retry).toHaveBeenCalledTimes(1);
    await expect(
      db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).resolves.toMatchObject([
      { intent_id: original.intent_id, phase: 'committed', recovery_required: false },
    ]);
  });

  it('keeps ambiguous reservations until the receiver fences the exact delayed prepare', async () => {
    const subject = await setup();
    let attempts = 0;
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => true,
      async command(action) {
        expect(action).toBe('prepare');
        return null;
      },
      async cancel(request) {
        attempts++;
        if (attempts === 1) return null;
        if (attempts === 2) return { ...request, outcome: 'canceled', subject: 'wrong-subject' };
        return { ...request, outcome: 'canceled' };
      },
      async effect() {
        throw new Error('an unprepared intent has no effects');
      },
    };
    await expect(runHeldWebAuthorityMutation(mutationFor(subject), transport)).rejects.toThrow(
      'Try again shortly'
    );
    await expect(
      db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).resolves.toMatchObject([{ phase: 'reserved' }]);
    await expireLease(subject);
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('failed');
    expect(
      await db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).toMatchObject([{ phase: 'aborted' }]);
    await expireLease(subject);
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('failed');
    await expireLease(subject);
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('aborted');
    expect(await mutationState(subject)).toBeNull();
    await expect(
      db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).resolves.toEqual([]);
  });

  it('never renews readiness across a concurrent writer', async () => {
    const subject = await setup();
    const heartbeat = jest.fn(async () => 'accepted' as const);
    const signal = AbortSignal.timeout(5000);
    const locked = Promise.withResolvers<number>();
    const gate = Promise.withResolvers<void>();
    const operationId = randomUUID();
    const writer = withWebAuthorityWriter(async tx => {
      await tx.insert(uts_web_authority_outbox).values({
        operation_id: operationId,
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'revoke',
        body: { actor: 'system:fixture', reason: 'access_block' },
      });
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      locked.resolve(rows[0].pid);
      await gate.promise;
    });
    let renewal: Promise<boolean> | undefined;
    try {
      const writerPid = await locked.promise;
      renewal = renewWebAuthorityReadiness(signal, async () => undefined, heartbeat);
      // The renewal takes the exclusive sender fence and must wait for this
      // writer to commit; that wait is a non-granted advisory lock.
      let waiting = 0;
      for (let attempt = 0; attempt < 2000 && waiting === 0; attempt++) {
        const { rows } = await db.execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE ${writerPid} = ANY(pg_blocking_pids(pid))
        `);
        waiting = rows[0]?.waiting ?? 0;
      }
      expect(waiting).toBe(1);
      // The writer must not have to wait out a renewal that is queued behind it.
      const { rows: armed } = await db.execute(sql`
        SELECT 1 FROM web_uts_authority.uts_web_authority_sender_fences
        WHERE held_until > clock_timestamp()
      `);
      expect(armed).toEqual([]);
      expect(heartbeat).not.toHaveBeenCalled();
      gate.resolve();
      await writer;
      await expect(renewal).resolves.toBe(false);
      expect(heartbeat).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await Promise.allSettled([writer, renewal]);
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.operation_id, operationId));
    }
  });

  it('does not send a heartbeat if the transaction publishing the fence cannot commit', async () => {
    await db.execute(sql`
      CREATE FUNCTION web_uts_authority.reject_fixture_fence_commit() RETURNS trigger
        LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_locks
          WHERE pid = pg_backend_pid() AND locktype = 'advisory'
            AND mode = 'ExclusiveLock' AND granted
        ) THEN
          RAISE EXCEPTION 'fixture refused fence commit';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE CONSTRAINT TRIGGER reject_fixture_fence_commit
      AFTER INSERT ON web_uts_authority.uts_web_authority_sender_fences
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      EXECUTE FUNCTION web_uts_authority.reject_fixture_fence_commit();
    `);
    try {
      const heartbeat = jest.fn(async () => 'refused' as const);
      await expect(
        renewWebAuthorityReadiness(AbortSignal.timeout(5000), async () => undefined, heartbeat)
      ).rejects.toThrow(/fixture refused fence commit|Failed query: commit/);
      expect(heartbeat).not.toHaveBeenCalled();
      const { rows } = await db.execute(sql`
        SELECT 1 FROM web_uts_authority.uts_web_authority_sender_fences
        WHERE held_until > clock_timestamp()
      `);
      expect(rows).toEqual([]);
    } finally {
      await db.execute(sql`
        DROP TRIGGER reject_fixture_fence_commit ON web_uts_authority.uts_web_authority_sender_fences;
        DROP FUNCTION web_uts_authority.reject_fixture_fence_commit();
      `);
    }
  });

  it('records and applies a prepared hold while a poolful of writers wait for the fence', async () => {
    const subject = await setup();
    const max = pool.options.max;
    if (max === undefined || max < 2) throw new Error('Expected a bounded writer pool');
    let fenceId: string | undefined;
    const controller = new AbortController();
    const writerWork = jest.fn(async () => undefined);
    let waiters: Promise<unknown> | undefined;
    const hold = runHeldWebAuthorityMutation(mutationFor(subject), {
      ...noRecoveryTransport,
      ready: async () => true,
      effect: async () => true,
      async command(action, request) {
        expect(action).toBe('prepare');
        return (
          (await withWebAuthorityReadiness(
            AbortSignal.timeout(5000),
            async () => ({
              outcome: 'prepared' as const,
              intent_id: request.intent_id,
              batch_digest: digest,
              applied_count: 0,
            }),
            { intentId: request.intent_id },
            async () => undefined,
            async (_signal, heartbeat) => {
              const { rows } = await db.execute<{ renewal_id: string }>(sql`
                SELECT renewal_id FROM web_uts_authority.uts_web_authority_sender_fences
                WHERE held_until = to_timestamp(${heartbeat.accept_by + 1_000} / 1000.0)
              `);
              expect(rows).toHaveLength(1);
              fenceId = rows[0].renewal_id;
              let acquisitions = 0;
              const attempted = Promise.withResolvers<void>();
              const observe = () => {
                if (++acquisitions === max) attempted.resolve();
              };
              pool.on('acquire', observe);
              try {
                const settled = Promise.allSettled(
                  Array.from({ length: max }, () =>
                    withWebAuthorityWriter(writerWork, { signal: controller.signal })
                  )
                );
                waiters = settled;
                await Promise.race([
                  attempted.promise,
                  settled.then(() => {
                    throw new Error('Poolful of writers did not reach the active fence');
                  }),
                ]);
              } finally {
                pool.off('acquire', observe);
              }
              return 'accepted';
            }
          )) ?? null
        );
      },
    });
    try {
      await expect(Promise.race([hold, sleep(3000, 'pool blocked')])).resolves.toBe('done');
      expect(writerWork).not.toHaveBeenCalled();
      expect(await mutationState(subject)).toBe('synthetic-recovery');
      const intents = await db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject));
      expect(intents).toMatchObject([{ phase: 'committed', batch_digest: digest }]);
    } finally {
      controller.abort();
      await waiters;
      if (fenceId !== undefined) {
        await db.execute(sql`
          DELETE FROM web_uts_authority.uts_web_authority_sender_fences
          WHERE renewal_id = ${fenceId}::uuid
        `);
      }
      await Promise.allSettled([hold]);
    }
  });

  it('gives an unguarded hold status fetch its own budget after minting', async () => {
    const mintBudget = new AbortController();
    const fetchBudget = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() =>
        mintBudget.signal.aborted ? fetchBudget.signal : mintBudget.signal
      );
    const reference = { subject: 'fixture', intent_id: randomUUID(), batch_digest: digest };
    const receipt = {
      outcome: 'prepared',
      intent_id: reference.intent_id,
      batch_digest: digest,
      applied_count: 0,
    };
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_resource, init) => {
      init?.signal?.throwIfAborted();
      return Response.json(receipt);
    });
    try {
      const transport = createWebAuthorityHoldTransport({
        issuer: 'https://uts.fixture.invalid',
        async mint() {
          mintBudget.abort();
          return 'synthetic';
        },
      });
      await expect(transport.command('status', reference)).resolves.toEqual(receipt);
    } finally {
      timeout.mockRestore();
      fetch.mockRestore();
    }
  });

  it('keeps writers fenced if the receiver clock lags and its heartbeat response is lost', async () => {
    const subject = await setup();
    const abort = new AbortController();
    const requestStarted = Promise.withResolvers<number>();
    const renewal = renewWebAuthorityReadiness(
      abort.signal,
      async () => undefined,
      async (signal, request) => {
        requestStarted.resolve(request.accept_by);
        const canceled = Promise.withResolvers<void>();
        signal.addEventListener('abort', () => canceled.resolve(), { once: true });
        await canceled.promise;
        return undefined;
      }
    );
    let writer: Promise<boolean | undefined> | undefined;
    try {
      const cutoff = await Promise.race([
        requestStarted.promise,
        renewal.then(() => {
          throw new Error('Renewal settled without sending a heartbeat');
        }),
      ]);
      writer = withWebAuthorityWriter(async tx => {
        const { rows: acquired } = await tx.execute<{ expired: boolean }>(sql`
          SELECT clock_timestamp() - interval '750 milliseconds' >=
            to_timestamp(${cutoff} / 1000.0) AS expired
        `);
        await tx
          .update(kilocode_users)
          .set({ blocked_reason: 'fixture write' })
          .where(eq(kilocode_users.id, subject));
        return acquired[0]?.expired;
      });
      const skew = jest.spyOn(Date, 'now').mockReturnValue(cutoff + 60_000);
      try {
        abort.abort();
        await expect(renewal).resolves.toBe(false);
      } finally {
        skew.mockRestore();
      }
      expect(await writer).toBe(true);
      expect(await mutationState(subject)).toBe('fixture write');
    } finally {
      abort.abort();
      await Promise.allSettled([renewal, writer]);
    }
  }, 25_000);

  it('keeps the renewal window durable when the renewing process is gone', async () => {
    await setup();
    const renewalId = randomUUID();
    const until = Date.now() + 1500;
    await db.transaction(tx => armWebAuthoritySenderFence(tx, renewalId, until));
    try {
      const started = Date.now();
      await withWebAuthorityWriter(async () => undefined);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
      expect(Date.now()).toBeGreaterThanOrEqual(until - 5);
    } finally {
      await db.execute(
        sql`DELETE FROM web_uts_authority.uts_web_authority_sender_fences WHERE renewal_id = ${renewalId}::uuid`
      );
    }
  }, 15_000);

  it.each(['accepted', 'refused'] as const)(
    'only drops the durable window immediately if the heartbeat is refused (%s)',
    async result => {
      const expired = randomUUID();
      await db.transaction(tx => armWebAuthoritySenderFence(tx, expired, 1));
      let heldUntil: number | undefined;
      try {
        await expect(
          renewWebAuthorityReadiness(
            AbortSignal.timeout(5000),
            async () => undefined,
            async (_signal, request) => {
              heldUntil = request.accept_by + 1_000;
              return result;
            }
          )
        ).resolves.toBe(result === 'accepted');
        if (heldUntil === undefined) throw new Error('No heartbeat was sent');
        const { rows } = await db.execute(sql`
          SELECT 1 FROM web_uts_authority.uts_web_authority_sender_fences
          WHERE held_until = to_timestamp(${heldUntil} / 1000.0)
            AND held_until > clock_timestamp()
        `);
        expect(rows).toHaveLength(result === 'accepted' ? 1 : 0);
        const prior = await db.execute(sql`
          SELECT 1 FROM web_uts_authority.uts_web_authority_sender_fences
          WHERE renewal_id = ${expired}::uuid
        `);
        expect(prior.rows).toEqual([]);
      } finally {
        await db.execute(sql`
          DELETE FROM web_uts_authority.uts_web_authority_sender_fences
          WHERE renewal_id = ${expired}::uuid
            OR held_until = to_timestamp(${heldUntil ?? 0} / 1000.0)
        `);
      }
    }
  );

  it('replays a membership effect the previous release committed and the receiver still holds', async () => {
    const subject = await setup();
    const intentId = randomUUID();
    const operationId = randomUUID();
    const organizationId = randomUUID();
    await db.insert(uts_web_authority_intents).values({
      subject,
      intent_id: intentId,
      phase: 'committed',
      batch_digest: digest,
      lease_id: randomUUID(),
      due_at: sql`clock_timestamp()`,
      request: {
        intent_id: intentId,
        subject,
        predecessor_version: 40,
        mutation_digest: digest,
        effects: [
          {
            kind: 'membership',
            body: {
              actor,
              operation_id: operationId,
              subject,
              source_version: 41,
              app_organization_id: organizationId,
              role: null,
            },
          },
        ],
      },
    });
    const delivered: { path: string; body: unknown }[] = [];
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname.endsWith('/hold/status')) {
        return Response.json({
          outcome: 'prepared',
          intent_id: intentId,
          batch_digest: digest,
          applied_count: 0,
        });
      }
      if (url.pathname.endsWith('/hold/commit')) {
        return Response.json({
          outcome: 'committed',
          intent_id: intentId,
          batch_digest: digest,
          applied_count: 1,
        });
      }
      if (url.pathname === '/internal/authority/membership') {
        delivered.push({
          path: url.pathname,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        });
        return Response.json({ outcome: 'applied', operation_id: operationId });
      }
      throw new Error(`Unexpected authority request ${url.pathname}`);
    });
    try {
      const transport = createWebAuthorityHoldTransport({
        issuer: 'http://127.0.0.1:8800',
        mint: async () => 'synthetic',
      });
      await expect(drainWebAuthorityHold(transport)).resolves.toBe('committed');
    } finally {
      fetch.mockRestore();
    }
    expect(delivered).toEqual([
      {
        path: '/internal/authority/membership',
        body: expect.objectContaining({
          operation_id: operationId,
          app_organization_id: organizationId,
          role: null,
        }),
      },
    ]);
    await expect(
      db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).resolves.toEqual([]);
  });

  it('does not let a retired straggler hold a foreground hold back', async () => {
    const subject = await setup();
    await db.insert(uts_web_authority_outbox).values({
      operation_id: randomUUID(),
      stream: 'user',
      subject,
      source_version: 1,
      kind: 'membership',
      body: { actor, app_organization_id: randomUUID(), role: null },
    });
    const transport: WebAuthorityHoldTransport = {
      ...noRecoveryTransport,
      ready: async () => true,
      async command(action, request) {
        return {
          outcome: action === 'commit' ? 'committed' : 'prepared',
          intent_id: request.intent_id,
          batch_digest: digest,
          applied_count: action === 'commit' ? 2 : 0,
        };
      },
      async effect() {
        return true;
      },
    };
    await expect(runHeldWebAuthorityMutation(mutationFor(subject), transport)).resolves.toBe(
      'done'
    );
  });

  it('discards an expired reservation the previous release staged for memberships only', async () => {
    const subject = await setup();
    const stranded = randomUUID();
    const plan = (intentId: string, effects: object[]) => ({
      prepare: {
        intent_id: intentId,
        subject,
        predecessor_version: 40,
        mutation_digest: digest,
        effects,
      },
      acknowledged: 0,
      multipart: { parts: ['[]', '[]'], nextOffset: 0 },
    });
    const other = await insertTestUser();
    const live = randomUUID();
    try {
      await db.insert(uts_web_authority_intents).values([
        {
          subject,
          intent_id: stranded,
          phase: 'reserved',
          lease_id: randomUUID(),
          due_at: sql`clock_timestamp()`,
          request: plan(stranded, [
            {
              kind: 'membership',
              body: {
                actor,
                operation_id: randomUUID(),
                subject,
                source_version: 41,
                app_organization_id: randomUUID(),
                role: null,
              },
            },
          ]),
        },
        {
          subject: other.id,
          intent_id: live,
          phase: 'reserved',
          lease_id: randomUUID(),
          due_at: sql`clock_timestamp()`,
          request: {
            prepare: {
              intent_id: live,
              subject: other.id,
              predecessor_version: 40,
              mutation_digest: digest,
              effects: [
                {
                  kind: 'email',
                  body: {
                    actor,
                    operation_id: randomUUID(),
                    subject: other.id,
                    source_version: 41,
                    primary_email: 'staged@example.test',
                  },
                },
              ],
            },
            acknowledged: 0,
            multipart: { parts: ['[]', '[]'], nextOffset: 0 },
          },
        },
      ]);
      const transport: WebAuthorityHoldTransport = {
        ...noRecoveryTransport,
        ready: async () => true,
        async command() {
          throw new Error('a retired reservation must never reach the receiver');
        },
        async effect() {
          throw new Error('a retired reservation must never reach the receiver');
        },
      };
      await expect(drainWebAuthorityHold(transport)).resolves.toBe('idle');
      await expect(
        db
          .select({ intentId: uts_web_authority_intents.intent_id })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, subject))
      ).resolves.toEqual([]);
      await expect(
        db
          .select({ intentId: uts_web_authority_intents.intent_id })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, other.id))
      ).resolves.toEqual([{ intentId: live }]);
    } finally {
      await db
        .delete(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, other.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, other.id));
    }
  });
});
