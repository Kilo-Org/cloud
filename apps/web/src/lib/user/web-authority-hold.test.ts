import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS } from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  drainWebAuthorityHold,
  runHeldWebAuthorityMutation,
  type WebAuthorityHoldTransport,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  acquireWebAuthoritySenderFence,
  armWebAuthoritySenderFence,
  clearWebAuthoritySenderFence,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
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
    await db
      .delete(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.subject, fixture));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, fixture));
    fixture = undefined;
  }
  await db.execute(
    sql`UPDATE web_uts_authority.uts_web_authority_sender_fences SET held_until = clock_timestamp()`
  );
});

const noRecoveryTransport = {
  async cancel() {
    throw new Error('Unexpected cancellation request');
  },
  async prepareChunk() {
    throw new Error('Unexpected chunk request');
  },
} satisfies Pick<WebAuthorityHoldTransport, 'cancel' | 'prepareChunk'>;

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
      db.transaction(tx =>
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
    const writer = db.transaction(async tx => {
      await acquireWebAuthoritySenderFence(tx);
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
    try {
      const writerPid = await locked.promise;
      const renewal = renewWebAuthorityReadiness(signal, async () => undefined, heartbeat);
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
      expect(heartbeat).not.toHaveBeenCalled();
      gate.resolve();
      await writer;
      await expect(renewal).resolves.toBe(false);
      expect(heartbeat).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      await writer;
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.operation_id, operationId));
    }
  });

  it('keeps a writer fenced through the cutoff when renewal times out', async () => {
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
    let writer: Promise<number> | undefined;
    try {
      const cutoff = await Promise.race([
        requestStarted.promise,
        renewal.then(() => {
          throw new Error('Renewal settled without sending a heartbeat');
        }),
      ]);
      const writerStarted = Promise.withResolvers<number>();
      writer = db.transaction(async tx => {
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        writerStarted.resolve(rows[0].pid);
        await acquireWebAuthoritySenderFence(tx);
        const acquiredAt = Date.now();
        await tx
          .update(kilocode_users)
          .set({ blocked_reason: 'fixture write' })
          .where(eq(kilocode_users.id, subject));
        return acquiredAt;
      });
      const pid = await writerStarted.promise;
      let waiting = false;
      for (let attempt = 0; attempt < 500 && !waiting; attempt++) {
        const { rows } = await db.execute(
          sql`SELECT 1 WHERE cardinality(pg_blocking_pids(${pid})) > 0`
        );
        waiting = rows.length === 1;
        if (!waiting) await sleep(2);
      }
      expect(waiting).toBe(true);
      abort.abort();
      await expect(renewal).resolves.toBe(false);
      expect(await writer).toBeGreaterThanOrEqual(cutoff + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS);
      expect(await mutationState(subject)).toBe('fixture write');
    } finally {
      abort.abort();
      await Promise.allSettled([renewal, writer]);
    }
  }, 25_000);

  it('keeps the renewal window durable when the renewing process is gone', async () => {
    const until = Date.now() + 1500;
    await armWebAuthoritySenderFence(until);
    const started = Date.now();
    await db.transaction(tx => acquireWebAuthoritySenderFence(tx));
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    expect(Date.now()).toBeGreaterThanOrEqual(until - 5);
  }, 15_000);

  it('closes the durable window before the renewal transaction commits', async () => {
    const heartbeat = jest.fn(async () => 'accepted' as const);
    await expect(
      renewWebAuthorityReadiness(AbortSignal.timeout(5000), async () => undefined, heartbeat)
    ).resolves.toBe(true);
    const { rows } = await db.execute<{ open: boolean }>(sql`
      SELECT held_until > clock_timestamp() AS open
      FROM web_uts_authority.uts_web_authority_sender_fences
    `);
    expect(rows).toEqual([]);
  });

  it('keeps a later renewal window when an earlier renewal clears its own', async () => {
    const first = await armWebAuthoritySenderFence(Date.now() + 5000);
    const second = await armWebAuthoritySenderFence(Date.now() + 5000);
    const windowOpen = sql`
      SELECT held_until > clock_timestamp() AS open
      FROM web_uts_authority.uts_web_authority_sender_fences
    `;
    await db.transaction(tx => clearWebAuthoritySenderFence(tx, first));
    const { rows: survived } = await db.execute<{ open: boolean }>(windowOpen);
    expect(survived[0]?.open).toBe(true);
    await db.transaction(tx => clearWebAuthoritySenderFence(tx, second));
    const { rows: closed } = await db.execute<{ open: boolean }>(windowOpen);
    expect(closed).toEqual([]);
  });

  it('keeps an ambiguous attempt window when another attempt arms and aborts', async () => {
    const ambiguous = await armWebAuthoritySenderFence(Date.now() + 5000);
    const aborted = await armWebAuthoritySenderFence(Date.now() + 3000);
    await db.transaction(tx => clearWebAuthoritySenderFence(tx, aborted));
    const { rows } = await db.execute<{ renewal_id: string; open: boolean }>(sql`
      SELECT renewal_id, held_until > clock_timestamp() AS open
      FROM web_uts_authority.uts_web_authority_sender_fences
    `);
    expect(rows).toEqual([{ renewal_id: ambiguous, open: true }]);
  });

  it('keeps a paused attempt window while a later renewal sends and clears its own', async () => {
    const paused = await armWebAuthoritySenderFence(Date.now() + 5000);
    const heartbeat = jest.fn(async () => 'accepted' as const);
    await expect(
      renewWebAuthorityReadiness(AbortSignal.timeout(5000), async () => undefined, heartbeat)
    ).resolves.toBe(true);
    const { rows } = await db.execute<{ renewal_id: string; open: boolean }>(sql`
      SELECT renewal_id, held_until > clock_timestamp() AS open
      FROM web_uts_authority.uts_web_authority_sender_fences
    `);
    expect(rows).toEqual([{ renewal_id: paused, open: true }]);
  });
});
