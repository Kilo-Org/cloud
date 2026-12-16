import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  kilocode_users,
  manual_request_label_attempts,
  manual_request_labels,
  microdollar_usage,
  usage_model,
  usage_session,
} from '@kilocode/db';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import { resolveUsageSessionId } from '@kilocode/db/lookup-ids';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import type { ClassifierOutput } from '@kilocode/auto-routing-contracts';
import { count, eq, inArray, like, sql } from 'drizzle-orm';
import {
  claimManualRequestLabel,
  markManualRequestLabelFailed,
  recordManualRequestLabelAttempt,
  writeManualRequestLabel,
  type ManualRequestClaim,
} from './manual-request-label-store';

const connectionString =
  process.env.POSTGRES_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const userPrefix = `manual-request-label-store-${randomUUID()}`;
const kiloUserId = userPrefix;
let client: ReturnType<typeof createDrizzleClient>;

const classification: ClassifierOutput = {
  taskType: 'debugging',
  subtaskType: 'bug_fixing',
  contextComplexity: 'medium',
  reasoningComplexity: 'high',
  riskLevel: 'low',
  executionMode: 'code_change',
  requiresTools: true,
  confidence: 0.75,
};

function newClaim() {
  return randomBytes(32).toString('base64url');
}

function followUp(requestClaim: string): ManualRequestClaim {
  return {
    kiloUserId,
    requestClaim,
    sessionId: 'session-1',
    usageId: randomUUID(),
    requestedModel: 'anthropic/claude-sonnet-4',
    stepKind: 'tool_follow_up',
  };
}

async function insertUser(id: string, blocked?: { at: string | null; reason: string | null }) {
  await client.db.insert(kilocode_users).values({
    id,
    google_user_email: `${id}@example.com`,
    google_user_name: id,
    google_user_image_url: '',
    stripe_customer_id: `cus_${id}`,
    blocked_at: blocked?.at ?? null,
    blocked_reason: blocked?.reason ?? null,
  });
}

async function newUser(blocked?: { at: string | null; reason: string | null }) {
  const id = `${userPrefix}-${randomUUID()}`;
  await insertUser(id, blocked);
  return id;
}

function everyWrite(
  userId: string,
  requestClaim: string,
  db: Parameters<typeof claimManualRequestLabel>[0] = client.db
) {
  return [
    () => claimManualRequestLabel(db, { ...followUp(requestClaim), kiloUserId: userId }),
    () =>
      recordManualRequestLabelAttempt(db, {
        kiloUserId: userId,
        requestClaim,
        usageId: randomUUID(),
      }),
    () =>
      writeManualRequestLabel(db, {
        kiloUserId: userId,
        requestClaim,
        classification,
        classifierModel: 'classifier-1',
      }),
    () => markManualRequestLabelFailed(db, { kiloUserId: userId, requestClaim }),
  ];
}

async function numericIdOf(userId: string) {
  const [row] = await client.db
    .select({ id: kilocode_users.user_numeric_id })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  return row?.id ?? -1;
}

async function labelsOf(userId: string) {
  return client.db
    .select()
    .from(manual_request_labels)
    .where(eq(manual_request_labels.user_numeric_id, await numericIdOf(userId)));
}

async function attemptsOf(userId: string) {
  return client.db
    .select()
    .from(manual_request_label_attempts)
    .where(eq(manual_request_label_attempts.user_numeric_id, await numericIdOf(userId)));
}

async function rowsOf(userId: string) {
  return [...(await labelsOf(userId)), ...(await attemptsOf(userId))];
}

async function sessionNumericId(sessionId: string) {
  const rows = await client.db
    .select({ id: usage_session.session_numeric_id })
    .from(usage_session)
    .where(eq(usage_session.session_id, sessionId));
  expect(rows).toHaveLength(1);
  return rows[0]?.id;
}

async function modelId(model: string) {
  const [row] = await client.db
    .select({ id: usage_model.usage_model_id })
    .from(usage_model)
    .where(eq(usage_model.usage_model, model));
  return row?.id;
}

async function readLabel(requestClaim: string) {
  const [row] = await client.db
    .select()
    .from(manual_request_labels)
    .where(eq(manual_request_labels.request_claim, requestClaim));
  return row;
}

describe('manual request label store', () => {
  beforeAll(async () => {
    client = createDrizzleClient({ connectionString, ssl: false });
    await insertUser(kiloUserId);
    await insertUser(`${kiloUserId}-other`);
  });

  afterAll(async () => {
    const userNumericIds = client.db
      .select({ id: kilocode_users.user_numeric_id })
      .from(kilocode_users)
      .where(like(kilocode_users.id, `${userPrefix}%`));
    await client.db
      .delete(manual_request_label_attempts)
      .where(inArray(manual_request_label_attempts.user_numeric_id, userNumericIds));
    await client.db
      .delete(manual_request_labels)
      .where(inArray(manual_request_labels.user_numeric_id, userNumericIds));
    await client.db
      .delete(cli_sessions_v2)
      .where(like(cli_sessions_v2.kilo_user_id, `${userPrefix}%`));
    await client.db.delete(kilocode_users).where(like(kilocode_users.id, `${userPrefix}%`));
    await client.pool.end();
  });

  it('lets only the first attempt claim a request and keeps its fields', async () => {
    const claim = followUp(newClaim());
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    expect(await claimManualRequestLabel(client.db, { ...claim, usageId: randomUUID() })).toBe(
      false
    );

    expect(await readLabel(claim.requestClaim)).toMatchObject({
      user_numeric_id: await numericIdOf(kiloUserId),
      session_numeric_id: await sessionNumericId('session-1'),
      step_kind: 2,
      turn_message_id: null,
      first_usage_id: claim.usageId,
      requested_model_id: await modelId('anthropic/claude-sonnet-4'),
      status: 1,
      task_type: null,
      labelled_at: null,
    });
  });

  it('stores the turn id of a first step', async () => {
    const requestClaim = newClaim();
    await claimManualRequestLabel(client.db, {
      ...followUp(requestClaim),
      stepKind: 'first_step',
      turnMessageId: 'msg-1',
    });

    expect(await readLabel(requestClaim)).toMatchObject({ step_kind: 1, turn_message_id: 'msg-1' });
  });

  it('records each attempt once, so a retried usage id keeps its first request', async () => {
    const usageId = randomUUID();
    const first = { kiloUserId, requestClaim: newClaim(), usageId };
    expect(await recordManualRequestLabelAttempt(client.db, first)).toBe(true);
    expect(
      await recordManualRequestLabelAttempt(client.db, { ...first, requestClaim: newClaim() })
    ).toBe(false);

    const rows = await client.db
      .select()
      .from(manual_request_label_attempts)
      .where(eq(manual_request_label_attempts.usage_id, usageId));
    expect(rows).toEqual([
      {
        usage_id: usageId,
        user_numeric_id: await numericIdOf(kiloUserId),
        request_claim: first.requestClaim,
      },
    ]);
  });

  it('keeps two labels and three attempts for a turn whose first step retries after midnight', async () => {
    const userId = await newUser();
    const firstStep = {
      ...followUp(newClaim()),
      kiloUserId: userId,
      stepKind: 'first_step' as const,
      turnMessageId: 'msg-1',
    };
    const toolFollowUp = { ...followUp(newClaim()), kiloUserId: userId };
    const attempt = (claim: ManualRequestClaim, usageId = claim.usageId) =>
      recordManualRequestLabelAttempt(client.db, {
        kiloUserId: userId,
        requestClaim: claim.requestClaim,
        usageId,
      });

    expect(await claimManualRequestLabel(client.db, firstStep)).toBe(true);
    expect(await attempt(firstStep)).toBe(true);
    expect(await claimManualRequestLabel(client.db, toolFollowUp)).toBe(true);
    expect(await attempt(toolFollowUp)).toBe(true);
    // No key holds a date, so a retry on the next day keeps the claim and adds only its attempt.
    const retryUsageId = randomUUID();
    const retry = { ...firstStep, usageId: retryUsageId };
    expect(await claimManualRequestLabel(client.db, retry)).toBe(false);
    expect(await attempt(retry)).toBe(true);
    expect(await labelsOf(userId)).toHaveLength(2);
    expect(await attemptsOf(userId)).toHaveLength(3);

    expect(await claimManualRequestLabel(client.db, retry)).toBe(false);
    expect(await attempt(retry)).toBe(false);
    expect(await labelsOf(userId)).toHaveLength(2);
    expect(await attemptsOf(userId)).toHaveLength(3);
    expect((await readLabel(firstStep.requestClaim))?.first_usage_id).toBe(firstStep.usageId);
  });

  it('resolves a request to one identity before and after its session syncs', async () => {
    const userId = await newUser();
    const sessionId = `session-${randomUUID()}`;
    const claim = { ...followUp(newClaim()), kiloUserId: userId, sessionId };
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    const before = await readLabel(claim.requestClaim);

    await client.db.insert(cli_sessions_v2).values({ session_id: sessionId, kilo_user_id: userId });
    expect(await claimManualRequestLabel(client.db, { ...claim, usageId: randomUUID() })).toBe(
      false
    );
    const next = { ...followUp(newClaim()), kiloUserId: userId, sessionId };
    expect(await claimManualRequestLabel(client.db, next)).toBe(true);

    expect(await labelsOf(userId)).toHaveLength(2);
    expect(await readLabel(claim.requestClaim)).toEqual(before);
    expect((await readLabel(next.requestClaim))?.session_numeric_id).toBe(
      before?.session_numeric_id
    );
    expect(before?.session_numeric_id).toBe(await sessionNumericId(sessionId));
  });

  it('resolves a session inserted by a concurrent transaction to its id', async () => {
    const sessionId = `session-${randomUUID()}`;
    let commit = () => {};
    const committing = new Promise<void>(resolve => {
      commit = resolve;
    });
    let inserted = () => {};
    const insertedFirst = new Promise<void>(resolve => {
      inserted = resolve;
    });
    const first = client.db.transaction(async tx => {
      const id = await resolveUsageSessionId(tx, sessionId);
      inserted();
      await committing;
      return id;
    });
    await insertedFirst;
    // Finds nothing, then its insert waits on the uncommitted one and returns nothing.
    const second = client.db.transaction(tx => resolveUsageSessionId(tx, sessionId));
    await waitForWait('transactionid');
    commit();

    const firstId = await first;
    expect(await second).toBe(firstId);
    expect(await sessionNumericId(sessionId)).toBe(firstId);
  });

  it('stores a session that is empty after the cap as null', async () => {
    const claim = { ...followUp(newClaim()), sessionId: '' };
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    expect((await readLabel(claim.requestClaim))?.session_numeric_id).toBeNull();
  });

  it('creates no customer usage rows for a labelled request', async () => {
    const userId = await newUser();
    const usageRows = async () =>
      (
        await client.db
          .select({ rows: count() })
          .from(microdollar_usage)
          .where(eq(microdollar_usage.kilo_user_id, userId))
      )[0]?.rows;
    const claim = { ...followUp(newClaim()), kiloUserId: userId };

    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    expect(await recordManualRequestLabelAttempt(client.db, claim)).toBe(true);
    expect(
      await writeManualRequestLabel(client.db, { ...claim, classification, classifierModel: 'c' })
    ).toBe(true);
    expect(await usageRows()).toBe(0);
  });

  it('writes the label codes once and leaves a labelled request settled', async () => {
    const claim = followUp(newClaim());
    await claimManualRequestLabel(client.db, claim);
    const label = { ...claim, classification, classifierModel: 'classifier-1' };

    expect(await writeManualRequestLabel(client.db, label)).toBe(true);
    expect(await writeManualRequestLabel(client.db, label)).toBe(false);
    expect(await markManualRequestLabelFailed(client.db, claim)).toBe(false);

    const row = await readLabel(claim.requestClaim);
    expect(row).toMatchObject({
      task_type: 2,
      subtask_type: 4,
      context_complexity: 2,
      reasoning_complexity: 3,
      risk_level: 1,
      execution_mode: 2,
      requires_tools: true,
      confidence: 0.75,
      classifier_model_id: await modelId('classifier-1'),
      status: 2,
    });
    expect(row?.labelled_at).not.toBeNull();
  });

  it('keeps the claim of a failed request with null labels and no later label', async () => {
    const claim = followUp(newClaim());
    await claimManualRequestLabel(client.db, claim);

    expect(
      await markManualRequestLabelFailed(client.db, { ...claim, classifierModel: 'classifier-1' })
    ).toBe(true);
    expect(
      await writeManualRequestLabel(client.db, { ...claim, classification, classifierModel: 'x' })
    ).toBe(false);
    expect(await claimManualRequestLabel(client.db, claim)).toBe(false);

    expect(await readLabel(claim.requestClaim)).toMatchObject({
      status: 3,
      classifier_model_id: await modelId('classifier-1'),
      task_type: null,
      labelled_at: null,
    });
  });

  it('does not label or fail a request that another user claimed', async () => {
    const claim = followUp(newClaim());
    await claimManualRequestLabel(client.db, claim);
    const other = { kiloUserId: `${kiloUserId}-other`, requestClaim: claim.requestClaim };

    expect(
      await writeManualRequestLabel(client.db, { ...other, classification, classifierModel: 'x' })
    ).toBe(false);
    expect(await markManualRequestLabelFailed(client.db, other)).toBe(false);
    expect((await readLabel(claim.requestClaim))?.status).toBe(1);
  });

  it('stores a long model as the id of its capped value', async () => {
    const claim = { ...followUp(newClaim()), requestedModel: `${'m'.repeat(256)}-suffix` };
    await claimManualRequestLabel(client.db, claim);

    const id = await modelId('m'.repeat(256));
    expect(id).toBeDefined();
    expect((await readLabel(claim.requestClaim))?.requested_model_id).toBe(id);
  });

  it('caps a model by code points like the rollups, keeping an astral character whole', async () => {
    const requestedModel = `${'n'.repeat(255)}\u{1F600}-suffix`;
    const claim = { ...followUp(newClaim()), requestedModel };
    await claimManualRequestLabel(client.db, claim);

    const { rows } = await client.db.execute<{ capped: string }>(
      sql`SELECT left(${requestedModel}, 256) AS capped`
    );
    const capped = rows[0]?.capped;
    expect(capped).toBe(`${'n'.repeat(255)}\u{1F600}`);
    const id = await modelId(capped ?? '');
    expect(id).toBeDefined();
    expect((await readLabel(claim.requestClaim))?.requested_model_id).toBe(id);
  });

  it.each([
    ['soft-deleted, as account erasure leaves it', () => createSoftDeletedBlockedReason(), null],
    ['blocked', () => 'abuse', '2026-01-01T00:00:00.000Z'],
    ['blocked with no reason', () => null, '2026-01-01T00:00:00.000Z'],
    // Session ingest refuses any blocked reason, even without a block time.
    ['blocked for another reason without a block time', () => 'review', null],
  ])('writes nothing when the user is %s', async (_case, reason, at) => {
    const userId = await newUser({ at, reason: reason() });
    const requestClaim = newClaim();

    for (const write of everyWrite(userId, requestClaim)) {
      expect(await write()).toBe(false);
    }
    expect(await rowsOf(userId)).toEqual([]);
  });

  it('does not write for a missing user', async () => {
    const userId = `${userPrefix}-missing`;
    for (const write of everyWrite(userId, newClaim())) {
      expect(await write()).toBe(false);
    }
    expect(await rowsOf(userId)).toEqual([]);
  });

  it.each([0, 1, 2, 3])(
    'waits for an erasure holding the erasure lock and then skips write %i',
    async index => {
      const userId = await newUser();
      const requestClaim = newClaim();
      // Labels and failures need a claim to update, so they would write if they ran first.
      if (index >= 2) {
        expect(
          await claimManualRequestLabel(client.db, {
            ...followUp(requestClaim),
            kiloUserId: userId,
          })
        ).toBe(true);
      }
      const erasure = await client.pool.connect();
      try {
        await erasure.query('BEGIN');
        await erasure.query(ERASURE_LOCK_SQL, [ACCOUNT_ERASURE_LOCK_KEY]);
        const write = everyWrite(userId, requestClaim)[index]?.();
        await waitForAdvisoryLockWait();
        await erasure.query(
          'UPDATE kilocode_users SET blocked_reason = $2, blocked_at = NULL WHERE id = $1',
          [userId, createSoftDeletedBlockedReason()]
        );
        await erasure.query('COMMIT');

        expect(await write).toBe(false);
      } finally {
        erasure.release();
      }
      expect(await rowsOf(userId)).toEqual(
        index >= 2 ? [expect.objectContaining({ status: 1, task_type: null })] : []
      );
    }
  );

  it.each([0, 1, 2, 3])(
    'waits for an account block updating the user row and then skips write %i',
    async index => {
      const userId = await newUser();
      const requestClaim = newClaim();
      if (index >= 2) {
        expect(
          await claimManualRequestLabel(client.db, {
            ...followUp(requestClaim),
            kiloUserId: userId,
          })
        ).toBe(true);
      }
      const block = await client.pool.connect();
      try {
        await block.query('BEGIN');
        await block.query(
          "UPDATE kilocode_users SET blocked_at = now(), blocked_reason = 'abuse' WHERE id = $1",
          [userId]
        );
        const write = everyWrite(userId, requestClaim)[index]?.();
        await waitForWait('transactionid');
        await block.query('COMMIT');

        expect(await write).toBe(false);
      } finally {
        block.release();
      }
      expect(await rowsOf(userId)).toEqual(
        index >= 2 ? [expect.objectContaining({ status: 1, task_type: null })] : []
      );
    }
  );

  it('adds no model or session rows for a claim that lost to an earlier one', async () => {
    const claim = followUp(newClaim());
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    const unseenModel = `model-${randomUUID()}`;
    const unseenSession = `session-${randomUUID()}`;

    expect(
      await claimManualRequestLabel(client.db, {
        ...claim,
        usageId: randomUUID(),
        requestedModel: unseenModel,
        sessionId: unseenSession,
      })
    ).toBe(false);

    expect(await modelId(unseenModel)).toBeUndefined();
    expect(
      await client.db
        .select()
        .from(usage_session)
        .where(eq(usage_session.session_id, unseenSession))
    ).toEqual([]);
  });

  it('adds no classifier model rows for a label or failure written after the request settled', async () => {
    const claim = followUp(newClaim());
    await claimManualRequestLabel(client.db, claim);
    expect(
      await writeManualRequestLabel(client.db, { ...claim, classification, classifierModel: 'c' })
    ).toBe(true);
    const lateLabelModel = `classifier-${randomUUID()}`;
    const lateFailureModel = `classifier-${randomUUID()}`;

    expect(
      await writeManualRequestLabel(client.db, {
        ...claim,
        classification,
        classifierModel: lateLabelModel,
      })
    ).toBe(false);
    expect(
      await markManualRequestLabelFailed(client.db, { ...claim, classifierModel: lateFailureModel })
    ).toBe(false);

    expect(await modelId(lateLabelModel)).toBeUndefined();
    expect(await modelId(lateFailureModel)).toBeUndefined();
    expect((await readLabel(claim.requestClaim))?.classifier_model_id).toBe(await modelId('c'));
  });

  it.each([0, 1, 2, 3])(
    'leaves no rows when write %i commits after an erasure that started during it',
    async index => {
      const userId = await newUser();
      const otherUserId = await newUser();
      const requestClaim = newClaim();
      if (index >= 2) {
        expect(
          await claimManualRequestLabel(client.db, {
            ...followUp(requestClaim),
            kiloUserId: userId,
          })
        ).toBe(true);
      }
      let commit = () => {};
      const committing = new Promise<void>(resolve => {
        commit = resolve;
      });
      let wrote = () => {};
      const written = new Promise<void>(resolve => {
        wrote = resolve;
      });
      // Runs the store's whole write, lock and insert or update included, then holds its
      // transaction open until the erasure is waiting on the lock.
      const heldDb: Parameters<typeof claimManualRequestLabel>[0] = {
        transaction: (run =>
          client.db.transaction(async tx => {
            const result = await run(tx);
            wrote();
            await committing;
            return result;
          })) as (typeof client.db)['transaction'],
      };
      const write = everyWrite(userId, requestClaim, heldDb)[index]?.();
      await written;

      const erasure = await client.pool.connect();
      try {
        await erasure.query('BEGIN');
        const erasing = (async () => {
          await erasure.query(ERASURE_LOCK_SQL, [ACCOUNT_ERASURE_LOCK_KEY]);
          const { rows } = await erasure.query<{ id: number }>(
            'UPDATE kilocode_users SET blocked_reason = $2 WHERE id = $1 RETURNING user_numeric_id AS id',
            [userId, createSoftDeletedBlockedReason()]
          );
          const userNumericId = rows[0]?.id;
          await erasure.query(
            'DELETE FROM manual_request_label_attempts WHERE user_numeric_id = $1',
            [userNumericId]
          );
          await erasure.query('DELETE FROM manual_request_labels WHERE user_numeric_id = $1', [
            userNumericId,
          ]);
          await erasure.query('COMMIT');
        })();
        await waitForAdvisoryLockWait();
        // Another user's write queues behind the erasure and then succeeds.
        const otherWrite = claimManualRequestLabel(client.db, {
          ...followUp(newClaim()),
          kiloUserId: otherUserId,
        });
        commit();

        expect(await write).toBe(true);
        await erasing;
        expect(await otherWrite).toBe(true);
      } finally {
        erasure.release();
      }
      expect(await rowsOf(userId)).toEqual([]);
      expect(await labelsOf(otherUserId)).toHaveLength(1);
    }
  );
});

// The form of account erasure's lockAccountErasure in apps/web.
const ERASURE_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1))';

/** Resolves once a backend is waiting on an advisory lock. */
function waitForAdvisoryLockWait() {
  return waitForWait('advisory');
}

/** Resolves once a backend is waiting on a lock of the given kind. */
async function waitForWait(waitEvent: 'advisory' | 'transactionid') {
  for (let i = 0; i < 100; i++) {
    const { rows } = await client.db.execute<{ waiting: number }>(sql`
      SELECT count(*)::int AS waiting
      FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND wait_event = ${waitEvent}
    `);
    if ((rows[0]?.waiting ?? 0) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`no transaction waited on a ${waitEvent} lock`);
}
