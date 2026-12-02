import { afterEach, describe, expect, it } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_web_authority_intents,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  drainWebAuthorityHold,
  runHeldWebAuthorityMutation,
  type WebAuthorityHoldTransport,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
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
});

describe('durable Web authority hold', () => {
  it('does not run with defaults off', async () => {
    delete process.env.UTS_WEB_AUTHORITY_HOLD;
    await expect(drainWebAuthorityHold()).resolves.toBe('disabled');
  });

  it('refuses a stale heartbeat before reserving or touching the account', async () => {
    const subject = await setup();
    const transport: WebAuthorityHoldTransport = {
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
    let throwOnce = true;
    const transport: WebAuthorityHoldTransport = {
      ready: async () => true,
      async command(action, request) {
        if (action === 'prepare' && throwOnce) {
          throwOnce = false;
          return null;
        }
        if (action === 'abort') {
          const [intent] = await db
            .select()
            .from(uts_web_authority_intents)
            .where(eq(uts_web_authority_intents.subject, subject));
          expect(intent?.phase).toBe('aborted');
          expect(await mutationState(subject)).toBeNull();
        }
        return {
          outcome: action === 'abort' ? 'aborted' : 'prepared',
          intent_id: request.intent_id,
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
});
