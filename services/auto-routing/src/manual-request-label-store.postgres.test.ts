import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deterministicUuidV7 } from '@kilocode/worker-utils/usage-id';
import { claimToBytes, usageIdTime } from '@kilocode/db/manual-request-label-time';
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
  beginManualRequest,
  claimManualRequestLabel,
  markManualRequestLabelFailed,
  recordManualRequestLabelAttempt,
  writeManualRequestLabel,
  type ManualRequestClaim,
} from './manual-request-label-store';

function fixtureUrl() {
  const value = process.env.POSTGRES_URL;
  if (!value) throw new Error('Set POSTGRES_URL for the disposable label store fixture');
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    url.pathname !== '/manual_request_labels_test' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Expected a disposable local manual_request_labels_test database');
  }
  return value;
}

const connectionString = fixtureUrl();
const now = new Date();
const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
const before = boundary - 1_000;
const after = boundary + 1_000;
const day = 86_400_000;

/** Creates the monthly label partitions covering the fixture's cross-month and day-36 timestamps. */
async function provisionLabelPartitions(from: number, to: number) {
  const monthOf = (time: number) => {
    const date = new Date(time);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  };
  const lastMonth = monthOf(to);
  for (let month = monthOf(from); month <= lastMonth; month = monthOf(month + 32 * day)) {
    const start = new Date(month).toISOString();
    const end = new Date(monthOf(month + 32 * day)).toISOString();
    for (const parent of ['manual_request_labels', 'manual_request_label_attempts']) {
      const name = `${parent}_${start.slice(0, 7).replace('-', '_')}`;
      await client.db.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."${parent}" FOR VALUES FROM ('${start}') TO ('${end}')`
        )
      );
    }
  }
}

function usageAt(time: number) {
  return deterministicUuidV7(time, randomBytes(16).toString('hex'));
}
const userPrefix = `manual-request-label-store-${randomUUID()}`;
const kiloUserId = userPrefix;
// Tags this suite's connections, so the open-transaction check ignores other clients.
const applicationName = userPrefix.slice(0, 63);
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

function followUp(requestClaim: string, firstUsageId = usageAt(before)): ManualRequestClaim {
  return {
    firstUsageId,
    kiloUserId,
    requestClaim,
    sessionId: 'session-1',
    usageId: firstUsageId,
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
  claim: ManualRequestClaim,
  db: Parameters<typeof claimManualRequestLabel>[0] = client.db
) {
  return [
    () => claimManualRequestLabel(db, claim),
    () => recordManualRequestLabelAttempt(db, claim),
    () =>
      writeManualRequestLabel(db, { ...claim, classification, classifierModel: 'classifier-1' }),
    () => markManualRequestLabelFailed(db, claim),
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
    .where(eq(manual_request_labels.request_claim, claimToBytes(requestClaim)));
  return row;
}

describe('manual request label store', () => {
  beforeAll(async () => {
    client = createDrizzleClient({
      connectionString,
      poolConfig: { application_name: applicationName },
      ssl: false,
    });
    await provisionLabelPartitions(Math.min(Date.now(), before), before + 37 * day);
    await insertUser(kiloUserId);
    await insertUser(`${kiloUserId}-other`);
  });

  afterAll(async () => {
    try {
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
    } finally {
      await client.pool.end();
    }
  });

  it('lets only the first attempt claim a request and keeps its fields', async () => {
    const claim = followUp(newClaim());
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    expect(await claimManualRequestLabel(client.db, { ...claim, usageId: usageAt(after) })).toBe(
      false
    );

    expect(await readLabel(claim.requestClaim)).toMatchObject({
      user_numeric_id: await numericIdOf(kiloUserId),
      session_numeric_id: await sessionNumericId('session-1'),
      step_kind: 2,
      request_claim: claimToBytes(claim.requestClaim),
      first_usage_id: claim.usageId,
      requested_model_id: await modelId('anthropic/claude-sonnet-4'),
      status: 1,
      task_type: null,
      labelled_at: null,
    });
  });

  it('keeps one manual label for A1 and A2 and links both attempts exactly once', async () => {
    const user = await newUser();
    const first = {
      ...followUp(newClaim()),
      kiloUserId: user,
      stepKind: 'first_step',
      turnMessageId: 'msg-1',
    } as const;
    const retry = { ...first, usageId: usageAt(after) };
    expect(await beginManualRequest(client.db, first)).toBe(true);
    expect(await beginManualRequest(client.db, retry)).toBe(false);
    expect(await beginManualRequest(client.db, retry)).toBe(false);
    expect(await labelsOf(user)).toHaveLength(1);
    expect((await attemptsOf(user)).map(row => row.usage_id).sort()).toEqual([
      first.usageId,
      retry.usageId,
    ]);
  });

  it('keeps two steps and three attempts across UTC months and ignores exact replays', async () => {
    const user = await newUser();
    const first = {
      ...followUp(newClaim()),
      kiloUserId: user,
      stepKind: 'first_step',
      turnMessageId: 'msg-1',
    } as const;
    const tool = {
      ...followUp(newClaim(), usageAt(after)),
      kiloUserId: user,
      turnMessageId: 'msg-1',
    };
    const retry = { ...first, usageId: usageAt(after) };
    for (const step of [first, tool, retry]) {
      expect(await claimManualRequestLabel(client.db, step)).toBe(step !== retry);
      expect(await recordManualRequestLabelAttempt(client.db, step)).toBe(true);
    }
    for (const step of [first, tool, retry]) {
      expect(await claimManualRequestLabel(client.db, step)).toBe(false);
      expect(await recordManualRequestLabelAttempt(client.db, step)).toBe(false);
    }
    expect(await labelsOf(user)).toHaveLength(2);
    const attempts = await attemptsOf(user);
    expect(attempts).toHaveLength(3);
    for (const step of [first, tool, retry]) {
      const link = attempts.find(row => row.usage_id === step.usageId);
      expect(link?.request_claim).toEqual(claimToBytes(step.requestClaim));
      expect(Date.parse(link?.created_at ?? '')).toBe(usageIdTime(step.usageId));
      expect(Date.parse(link?.label_created_at ?? '')).toBe(usageIdTime(step.firstUsageId));
    }
    expect((await readLabel(first.requestClaim))?.step_kind).toBe(1);
  });

  it('looks up an existing claim in the window without relying on the composite primary key', async () => {
    const user = await newUser();
    const requestClaim = newClaim();
    const original = { ...followUp(requestClaim, usageAt(before)), kiloUserId: user };
    expect(await claimManualRequestLabel(client.db, original)).toBe(true);

    for (const time of [after, before + 35 * day]) {
      const distinctFirstUsageId = usageAt(time);
      expect(distinctFirstUsageId).not.toBe(original.firstUsageId);
      const alternate = {
        ...followUp(requestClaim, distinctFirstUsageId),
        kiloUserId: user,
      };
      expect(await claimManualRequestLabel(client.db, alternate)).toBe(false);
    }
    expect(await labelsOf(user)).toHaveLength(1);

    const outside = {
      ...followUp(requestClaim, usageAt(before + 35 * day + 1)),
      kiloUserId: user,
    };
    expect(outside.firstUsageId).not.toBe(original.firstUsageId);
    expect(await claimManualRequestLabel(client.db, outside)).toBe(true);
    const labels = await labelsOf(user);
    expect(labels).toHaveLength(2);
    expect(labels.every(row => row.request_claim.equals(claimToBytes(requestClaim)))).toBe(true);
    expect(labels.map(row => row.first_usage_id).sort()).toEqual(
      [original.firstUsageId, outside.firstUsageId].sort()
    );
  });

  it('reuses through day 35 and skips known older retries without aging a new tool step', async () => {
    const user = await newUser();
    const first = {
      ...followUp(newClaim()),
      kiloUserId: user,
      stepKind: 'first_step',
      turnMessageId: 'msg-old-turn',
    } as const;
    expect(await claimManualRequestLabel(client.db, first)).toBe(true);
    expect(await recordManualRequestLabelAttempt(client.db, first)).toBe(true);
    expect(await markManualRequestLabelFailed(client.db, first)).toBe(true);
    const last = { ...first, usageId: usageAt(before + 35 * day) };
    expect(await claimManualRequestLabel(client.db, last)).toBe(false);
    expect(await recordManualRequestLabelAttempt(client.db, last)).toBe(true);
    for (const time of [before + 35 * day + 1, before + 36 * day]) {
      const late = { ...first, usageId: usageAt(time) };
      expect(await claimManualRequestLabel(client.db, late)).toBe(false);
      expect(await recordManualRequestLabelAttempt(client.db, late)).toBe(false);
    }
    expect(await labelsOf(user)).toHaveLength(1);
    const links = await attemptsOf(user);
    expect(links).toHaveLength(2);
    expect(links.every(row => Date.parse(row.label_created_at) === before)).toBe(true);
    const tool = {
      ...followUp(newClaim(), usageAt(before + 36 * day)),
      kiloUserId: user,
      turnMessageId: first.turnMessageId,
    };
    expect(await claimManualRequestLabel(client.db, tool)).toBe(true);
    expect(await recordManualRequestLabelAttempt(client.db, tool)).toBe(true);
    expect(await labelsOf(user)).toHaveLength(2);
  });

  it('does not claim a known day-36 retry even with no retained label', async () => {
    const user = await newUser();
    const late = { ...followUp(newClaim()), kiloUserId: user, usageId: usageAt(before + 36 * day) };
    expect(await claimManualRequestLabel(client.db, late)).toBe(false);
    expect(await recordManualRequestLabelAttempt(client.db, late)).toBe(false);
    expect(await rowsOf(user)).toEqual([]);
  });

  it('does not invent a link or move an attempt to another claim or user', async () => {
    const first = followUp(newClaim());
    const second = followUp(newClaim());
    expect(await recordManualRequestLabelAttempt(client.db, first)).toBe(false);
    expect(await claimManualRequestLabel(client.db, first)).toBe(true);
    expect(await claimManualRequestLabel(client.db, second)).toBe(true);
    expect(await recordManualRequestLabelAttempt(client.db, first)).toBe(true);
    expect(
      await recordManualRequestLabelAttempt(client.db, { ...second, usageId: first.usageId })
    ).toBe(false);
    expect(
      await recordManualRequestLabelAttempt(client.db, {
        ...first,
        kiloUserId: `${kiloUserId}-other`,
        usageId: usageAt(after),
      })
    ).toBe(false);
    const [row] = await client.db
      .select()
      .from(manual_request_label_attempts)
      .where(eq(manual_request_label_attempts.usage_id, first.usageId));
    expect(row?.request_claim).toEqual(claimToBytes(first.requestClaim));
  });

  it.each([false, true])(
    'serializes cross-month claims with retry leading = %s',
    async retryLeads => {
      const user = await newUser();
      const first = { ...followUp(newClaim()), kiloUserId: user };
      const retry = { ...first, usageId: usageAt(after) };
      const [leader, follower] = retryLeads ? [retry, first] : [first, retry];
      const waiter = pidDb();
      let pending: Promise<boolean> | undefined;
      try {
        await client.db.transaction(async tx => {
          expect(await claimManualRequestLabel(tx, leader)).toBe(true);
          const holder = await backendPid(tx);
          pending = claimManualRequestLabel(waiter.db, follower);
          await waitForWait(await waiter.pid(pending), holder, 'advisory');
          expect(await recordManualRequestLabelAttempt(tx, leader)).toBe(true);
        });
        expect(await pending).toBe(false);
        expect(await recordManualRequestLabelAttempt(client.db, follower)).toBe(true);
        for (const delivery of [leader, follower]) {
          expect(await recordManualRequestLabelAttempt(client.db, delivery)).toBe(false);
        }
        expect(await labelsOf(user)).toMatchObject([{ first_usage_id: first.usageId }]);
        const attempts = await attemptsOf(user);
        expect(attempts).toHaveLength(2);
        expect(attempts.every(row => Date.parse(row.label_created_at) === before)).toBe(true);
      } finally {
        await settle(pending);
      }
    }
  );

  it('sanitizes only model names, including on failed classifications', async () => {
    const claim = {
      ...followUp(newClaim()),
      requestedModel: 'm\0a\ud800b' + 'x'.repeat(1_000_000),
    };
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    expect(
      await markManualRequestLabelFailed(client.db, { ...claim, classifierModel: 'x\0y\udfff' })
    ).toBe(true);
    expect(await readLabel(claim.requestClaim)).toMatchObject({
      requested_model_id: await modelId('ma\ufffdb' + 'x'.repeat(252)),
      classifier_model_id: await modelId('xy\ufffd'),
    });
  });

  it('rejects delayed writes after erasure and keeps a second user sharing the session', async () => {
    const erased = await newUser();
    const kept = await newUser();
    const sessionId = `shared-${randomUUID()}`;
    for (const user of [erased, kept]) {
      for (const time of [before, after]) {
        const claim = { ...followUp(newClaim(), usageAt(time)), kiloUserId: user, sessionId };
        expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
        expect(await recordManualRequestLabelAttempt(client.db, claim)).toBe(true);
      }
    }
    const id = await numericIdOf(erased);
    const original = (await labelsOf(erased))[0];
    expect(original).toBeDefined();
    await client.db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))`);
      await tx
        .update(kilocode_users)
        .set({ blocked_reason: createSoftDeletedBlockedReason() })
        .where(eq(kilocode_users.id, erased));
      await tx
        .delete(manual_request_label_attempts)
        .where(eq(manual_request_label_attempts.user_numeric_id, id));
      await tx.delete(manual_request_labels).where(eq(manual_request_labels.user_numeric_id, id));
    });
    const delayed = {
      ...followUp(original.request_claim.toString('base64url'), original.first_usage_id),
      usageId: usageAt(after + 1_000),
      kiloUserId: erased,
      sessionId,
    };
    for (const write of everyWrite(delayed)) expect(await write()).toBe(false);
    expect(await rowsOf(erased)).toEqual([]);
    expect(await labelsOf(kept)).toHaveLength(2);
    expect(await attemptsOf(kept)).toHaveLength(2);
  });

  it('locks users under the worker grants but cannot modify them', async () => {
    // Fixture only. The role, trigger, grants and writes all roll back together.
    const rollback = new Error('roll back restricted role');
    await expect(
      client.db.transaction(async tx => {
        await tx.execute(sql`
          CREATE ROLE label_store_fixture NOLOGIN;
          GRANT USAGE ON SCHEMA public TO label_store_fixture;
          GRANT SELECT (id, user_numeric_id, blocked_at, blocked_reason), UPDATE (id)
            ON kilocode_users TO label_store_fixture;
          CREATE FUNCTION deny_label_store_update() RETURNS trigger
            LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
            BEGIN
              RAISE EXCEPTION 'label store cannot update users' USING ERRCODE = '42501';
            END
            $$;
          REVOKE ALL ON FUNCTION deny_label_store_update() FROM PUBLIC;
          CREATE TRIGGER deny_label_store_update BEFORE UPDATE OF id ON kilocode_users
            FOR EACH ROW WHEN (current_user = 'label_store_fixture')
            EXECUTE FUNCTION deny_label_store_update();
          GRANT SELECT, INSERT ON usage_model, usage_session TO label_store_fixture;
          GRANT USAGE ON SEQUENCE usage_model_usage_model_id_seq,
            usage_session_session_numeric_id_seq TO label_store_fixture;
          GRANT INSERT, SELECT (request_claim, user_numeric_id, created_at, first_usage_id, status),
            UPDATE (task_type, subtask_type, context_complexity, reasoning_complexity, risk_level,
              execution_mode, requires_tools, confidence, classifier_model_id, status, labelled_at)
            ON manual_request_labels TO label_store_fixture;
          GRANT INSERT, SELECT (usage_id, created_at)
            ON manual_request_label_attempts TO label_store_fixture;
          SET LOCAL ROLE label_store_fixture;
        `);
        const claim = {
          ...followUp(newClaim()),
          requestedModel: `role-model-${randomUUID()}`,
          sessionId: `role-session-${randomUUID()}`,
        };
        expect(await claimManualRequestLabel(tx, claim)).toBe(true);
        expect(await recordManualRequestLabelAttempt(tx, claim)).toBe(true);
        expect(
          await writeManualRequestLabel(tx, { ...claim, classification, classifierModel: 'role' })
        ).toBe(true);
        const failed = followUp(newClaim());
        expect(await claimManualRequestLabel(tx, failed)).toBe(true);
        expect(await markManualRequestLabelFailed(tx, failed)).toBe(true);
        for (const update of [
          sql`UPDATE kilocode_users SET id = id WHERE id = ${kiloUserId}`,
          sql`UPDATE kilocode_users SET blocked_at = now() WHERE id = ${kiloUserId}`,
        ]) {
          await expect(
            tx.transaction(savepoint => savepoint.execute(update))
          ).rejects.toMatchObject({
            cause: { code: '42501' },
          });
        }
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('resolves a request to one identity before and after its session syncs', async () => {
    const userId = await newUser();
    const sessionId = `session-${randomUUID()}`;
    const claim = { ...followUp(newClaim()), kiloUserId: userId, sessionId };
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
    const original = await readLabel(claim.requestClaim);

    await client.db.insert(cli_sessions_v2).values({ session_id: sessionId, kilo_user_id: userId });
    expect(await claimManualRequestLabel(client.db, { ...claim, usageId: usageAt(after) })).toBe(
      false
    );
    const next = { ...followUp(newClaim()), kiloUserId: userId, sessionId };
    expect(await claimManualRequestLabel(client.db, next)).toBe(true);

    expect(await labelsOf(userId)).toHaveLength(2);
    expect(await readLabel(claim.requestClaim)).toEqual(original);
    expect((await readLabel(next.requestClaim))?.session_numeric_id).toBe(
      original?.session_numeric_id
    );
    expect(original?.session_numeric_id).toBe(await sessionNumericId(sessionId));
  });

  it('resolves a session inserted by a concurrent transaction to its id', async () => {
    const sessionId = `session-${randomUUID()}`;
    let commit = () => {};
    const committing = new Promise<void>(resolve => {
      commit = resolve;
    });
    let inserted = (_pid: number) => {};
    const insertedFirst = new Promise<number>(resolve => {
      inserted = resolve;
    });
    const first = client.db.transaction(async tx => {
      const id = await resolveUsageSessionId(tx, sessionId);
      inserted(await backendPid(tx));
      await committing;
      return id;
    });
    const second = pidDb();
    let secondId: Promise<number> | undefined;
    try {
      const firstPid = await Promise.race([
        insertedFirst,
        first.then(() => {
          throw new Error('session insert finished before its gate');
        }),
      ]);
      // Finds nothing, then its insert waits on the uncommitted one and returns nothing.
      secondId = second.db.transaction(tx => resolveUsageSessionId(tx, sessionId));
      await waitForWait(await second.pid(secondId), firstPid, 'transactionid');
      commit();

      const firstId = await first;
      expect(await secondId).toBe(firstId);
      expect(await sessionNumericId(sessionId)).toBe(firstId);
    } finally {
      commit();
      await settle(first, secondId);
    }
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
    const other = { ...claim, kiloUserId: `${kiloUserId}-other` };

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

  it('strips NUL before capping the model so NULs do not consume the cap', async () => {
    const claim = {
      ...followUp(newClaim()),
      requestedModel: `${'\0'.repeat(257)}${'a'.repeat(256)}`,
    };
    await claimManualRequestLabel(client.db, claim);

    const id = await modelId('a'.repeat(256));
    expect(id).toBeDefined();
    expect((await readLabel(claim.requestClaim))?.requested_model_id).toBe(id);
  });

  it('accepts a model whose 256th code point lands exactly at the raw scan bound', async () => {
    const identity = `${'e'.repeat(220)}${randomUUID()}`;
    const claim = {
      ...followUp(newClaim()),
      requestedModel: `${'\0'.repeat(1024 - identity.length)}${identity}`,
    };
    expect(await claimManualRequestLabel(client.db, claim)).toBe(true);

    const id = await modelId(identity);
    expect(id).toBeDefined();
    expect((await readLabel(claim.requestClaim))?.requested_model_id).toBe(id);
  });

  it('skips an over-limit model without writes or disturbing prior labels', async () => {
    const user = await newUser();
    const existing = { ...followUp(newClaim()), kiloUserId: user };
    expect(await claimManualRequestLabel(client.db, existing)).toBe(true);
    const skippedIdentity = `${'s'.repeat(220)}${randomUUID()}`;
    const skippedModel = `${'\0'.repeat(769)}${skippedIdentity}`;
    expect(await modelId(skippedIdentity)).toBeUndefined();
    const skipped = {
      ...followUp(newClaim()),
      kiloUserId: user,
      requestedModel: skippedModel,
    };

    expect(await claimManualRequestLabel(client.db, skipped)).toBe(false);
    expect(
      await writeManualRequestLabel(client.db, {
        kiloUserId: user,
        firstUsageId: skipped.firstUsageId,
        requestClaim: skipped.requestClaim,
        classification,
        classifierModel: skippedModel,
      })
    ).toBe(false);
    expect(
      await markManualRequestLabelFailed(client.db, {
        kiloUserId: user,
        firstUsageId: skipped.firstUsageId,
        requestClaim: skipped.requestClaim,
        classifierModel: skippedModel,
      })
    ).toBe(false);
    expect(await readLabel(skipped.requestClaim)).toBeUndefined();
    expect(await modelId(skippedIdentity)).toBeUndefined();
    expect(await labelsOf(user)).toHaveLength(1);
    expect((await labelsOf(user))[0]?.first_usage_id).toBe(existing.firstUsageId);

    const retry = { ...existing, usageId: usageAt(after) };
    expect(await claimManualRequestLabel(client.db, retry)).toBe(false);
    expect(await recordManualRequestLabelAttempt(client.db, retry)).toBe(true);
    expect(await attemptsOf(user)).toHaveLength(1);
  });

  it('does not split surrogate pairs at the raw scan bound', async () => {
    const exact = {
      ...followUp(newClaim()),
      requestedModel: `${'\0'.repeat(1022)}\u{1F600}`,
    };
    expect(await claimManualRequestLabel(client.db, exact)).toBe(true);
    const id = await modelId('\u{1F600}');
    expect(id).toBeDefined();
    expect((await readLabel(exact.requestClaim))?.requested_model_id).toBe(id);

    const withSuffix = {
      ...followUp(newClaim()),
      requestedModel: `${'\0'.repeat(1021)}\u{1F600}z`,
    };
    expect(await claimManualRequestLabel(client.db, withSuffix)).toBe(true);
    const suffixId = await modelId('\u{1F600}z');
    expect(suffixId).toBeDefined();
    expect((await readLabel(withSuffix.requestClaim))?.requested_model_id).toBe(suffixId);

    const straddling = {
      ...followUp(newClaim()),
      requestedModel: `${'\0'.repeat(1023)}\u{1F600}`,
    };
    expect(await claimManualRequestLabel(client.db, straddling)).toBe(false);
    expect(await readLabel(straddling.requestClaim)).toBeUndefined();

    const inBudgetWithSuffix = {
      ...followUp(newClaim()),
      requestedModel: `${'\0'.repeat(1022)}\u{1F600}z`,
    };
    expect(await claimManualRequestLabel(client.db, inBudgetWithSuffix)).toBe(false);
    expect(await readLabel(inBudgetWithSuffix.requestClaim)).toBeUndefined();
  });

  it('skips suffixes after a high surrogate in the last allowed unit without writing', async () => {
    const user = await newUser();
    const pointsPrefix = `${'g'.repeat(219)}${randomUUID()}`;
    const prefix = `${'\0'.repeat(1023 - pointsPrefix.length)}${pointsPrefix}`;
    const expectedIdentity = `${pointsPrefix}\uFFFD`;
    const suffixes = ['\uDC00', 'a', '\uD800'];

    for (const suffix of suffixes) {
      const claim = {
        ...followUp(newClaim()),
        kiloUserId: user,
        requestedModel: `${prefix}\uD800${suffix}`,
      };
      expect(await claimManualRequestLabel(client.db, claim)).toBe(false);
      expect(await readLabel(claim.requestClaim)).toBeUndefined();
    }
    expect(await modelId(expectedIdentity)).toBeUndefined();
    expect(await labelsOf(user)).toEqual([]);

    const exactEnd = {
      ...followUp(newClaim()),
      kiloUserId: user,
      requestedModel: `${prefix}\uD800`,
    };
    expect(await claimManualRequestLabel(client.db, exactEnd)).toBe(true);
    const exactId = await modelId(expectedIdentity);
    expect(exactId).toBeDefined();
    expect((await readLabel(exactEnd.requestClaim))?.requested_model_id).toBe(exactId);

    const determinedIdentity = `${'d'.repeat(220)}${randomUUID()}`;
    const determined = {
      ...followUp(newClaim()),
      kiloUserId: user,
      requestedModel: `${'\0'.repeat(767)}${determinedIdentity}\uD800a`,
    };
    expect(await claimManualRequestLabel(client.db, determined)).toBe(true);
    expect((await readLabel(determined.requestClaim))?.requested_model_id).toBe(
      await modelId(determinedIdentity)
    );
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
    const claim = { ...followUp(newClaim()), kiloUserId: userId };

    for (const write of everyWrite(claim)) {
      expect(await write()).toBe(false);
    }
    expect(await rowsOf(userId)).toEqual([]);
  });

  it('does not write for a missing user', async () => {
    const userId = `${userPrefix}-missing`;
    for (const write of everyWrite({ ...followUp(newClaim()), kiloUserId: userId })) {
      expect(await write()).toBe(false);
    }
    expect(await rowsOf(userId)).toEqual([]);
  });

  it.each([0, 1, 2, 3])(
    'waits for an erasure holding the erasure lock and then skips write %i',
    async index => {
      const userId = await newUser();
      const claim = { ...followUp(newClaim()), kiloUserId: userId };
      if (index > 0) expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
      const writer = pidDb();
      let write: Promise<boolean> | undefined;
      await withConnection(
        async erasure => {
          await erasure.query('BEGIN');
          await erasure.query(ERASURE_LOCK_SQL, [ACCOUNT_ERASURE_LOCK_KEY]);
          write = everyWrite(claim, writer.db)[index]();
          await waitForWait(await writer.pid(write), await backendPid(erasure), 'advisory');
          await erasure.query(
            'UPDATE kilocode_users SET blocked_reason = $2, blocked_at = NULL WHERE id = $1',
            [userId, createSoftDeletedBlockedReason()]
          );
          await erasure.query('COMMIT');

          expect(await write).toBe(false);
        },
        () => settle(write)
      );
      expect(await rowsOf(userId)).toEqual(
        index > 0 ? [expect.objectContaining({ status: 1, task_type: null })] : []
      );
    }
  );

  it.each([0, 1, 2, 3])(
    'waits for an account block updating the user row and then skips write %i',
    async index => {
      const userId = await newUser();
      const claim = { ...followUp(newClaim()), kiloUserId: userId };
      if (index > 0) expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
      const writer = pidDb();
      let write: Promise<boolean> | undefined;
      await withConnection(
        async block => {
          await block.query('BEGIN');
          await block.query(
            "UPDATE kilocode_users SET blocked_at = now(), blocked_reason = 'abuse' WHERE id = $1",
            [userId]
          );
          write = everyWrite(claim, writer.db)[index]();
          await waitForWait(await writer.pid(write), await backendPid(block), 'transactionid');
          await block.query('COMMIT');

          expect(await write).toBe(false);
        },
        () => settle(write)
      );
      expect(await rowsOf(userId)).toEqual(
        index > 0 ? [expect.objectContaining({ status: 1, task_type: null })] : []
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
        usageId: usageAt(after),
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
      const claim = { ...followUp(newClaim()), kiloUserId: userId };
      if (index > 0) expect(await claimManualRequestLabel(client.db, claim)).toBe(true);
      let commit = () => {};
      const committing = new Promise<void>(resolve => {
        commit = resolve;
      });
      let wrote = (_pid: number) => {};
      const written = new Promise<number>(resolve => {
        wrote = resolve;
      });
      // Runs the store's whole write, lock and insert or update included, then holds its
      // transaction open until the erasure is waiting on the lock.
      const heldDb: Parameters<typeof claimManualRequestLabel>[0] = {
        transaction: (run =>
          client.db.transaction(async tx => {
            const result = await run(tx);
            wrote(await backendPid(tx));
            await committing;
            return result;
          })) as (typeof client.db)['transaction'],
      };
      const write = everyWrite(claim, heldDb)[index]();
      let erasing: Promise<void> | undefined;
      let otherWrite: Promise<boolean> | undefined;
      await withConnection(
        async erasure => {
          const writePid = await Promise.race([
            written,
            write.then(() => {
              throw new Error('write finished before its gate');
            }),
          ]);
          const erasurePid = await backendPid(erasure);
          await erasure.query('BEGIN');
          erasing = (async () => {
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
          await waitForWait(erasurePid, writePid, 'advisory');
          // Another user's write queues behind the erasure and then succeeds.
          otherWrite = claimManualRequestLabel(client.db, {
            ...followUp(newClaim()),
            kiloUserId: otherUserId,
          });
          commit();

          expect(await write).toBe(true);
          await erasing;
          expect(await otherWrite).toBe(true);
        },
        () => {
          commit();
          return settle(write, erasing, otherWrite);
        }
      );
      expect(await rowsOf(userId)).toEqual([]);
      expect(await labelsOf(otherUserId)).toHaveLength(1);
    }
  );

  it.each(['advisory', 'transactionid'] as const)(
    'does not count another backend waiting on a %s lock as the awaited waiter',
    async waitEvent => {
      const holder = await client.pool.connect();
      let holderPid: number | undefined;
      let bystander: PoolClient | undefined;
      let bystanderPid: number | undefined;
      let bystanderWait: Promise<unknown> | undefined;
      const cleanupErrors: unknown[] = [];
      let testFailed = false;
      try {
        bystander = await client.pool.connect();
        const userId = await newUser();
        holderPid = await backendPid(holder);
        bystanderPid = await backendPid(bystander);
        await holder.query('BEGIN');
        await bystander.query('BEGIN');
        if (waitEvent === 'advisory') {
          await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
          bystanderWait = bystander.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
        } else {
          await holder.query("UPDATE kilocode_users SET blocked_reason = 'x' WHERE id = $1", [
            userId,
          ]);
          bystanderWait = bystander.query(
            "UPDATE kilocode_users SET blocked_reason = 'y' WHERE id = $1",
            [userId]
          );
        }
        await waitForWait(bystanderPid, holderPid, waitEvent);

        // The awaited waiter is idle, so the probe must time out despite the bystander.
        const idle = await client.pool.connect();
        try {
          const idlePid = await backendPid(idle);
          await expect(waitForWait(idlePid, holderPid, waitEvent, 200)).rejects.toThrow(
            `backend ${idlePid} never waited on a ${waitEvent} lock held by ${holderPid}`
          );
        } finally {
          idle.release();
        }
      } catch (error) {
        testFailed = true;
        throw error;
      } finally {
        try {
          await rollbackAndRelease(holder, holderPid);
        } catch (error) {
          cleanupErrors.push(error);
        }
        await settle(bystanderWait);
        try {
          await rollbackAndRelease(bystander, bystanderPid);
        } catch (error) {
          cleanupErrors.push(error);
        }
        if (testFailed && cleanupErrors.length > 0) {
          console.error('lock-test cleanup error after primary failure:', cleanupErrors[0]);
        }
      }
      if (cleanupErrors.length > 0) {
        throw cleanupErrors[0];
      }
    }
  );

  it('leaves no open transaction on its connections', async () => {
    const { rows } = await client.db.execute<{ pid: number; state: string }>(sql`
      SELECT pid, state
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND application_name = ${applicationName}
        AND pid <> pg_backend_pid()
        AND (state LIKE 'idle in transaction%' OR state = 'active')
    `);
    expect(rows).toEqual([]);
  });
});

// The form of account erasure's lockAccountErasure in apps/web.
const ERASURE_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1))';

/** Waits are probed this often, and give up before Vitest's 5 s test timeout so cleanup runs. */
const WAIT_POLL_MS = 20;
const WAIT_TIMEOUT_MS = 3_000;

const connectPooled = () => client.pool.connect();
type PoolClient = Awaited<ReturnType<typeof connectPooled>>;
type Queryable = { query: (text: string) => Promise<{ rows: unknown[] }> };
type Executable = { execute: (typeof client.db)['execute'] };

/** The backend pid of a pooled connection or of a Drizzle transaction. */
async function backendPid(connection: Queryable | Executable): Promise<number> {
  const { rows } =
    'execute' in connection
      ? await connection.execute(sql`SELECT pg_backend_pid() AS pid`)
      : await connection.query('SELECT pg_backend_pid() AS pid');
  return (rows[0] as { pid: number }).pid;
}

/** A store database whose transactions report their backend pid before running the write. */
function pidDb() {
  let resolvePid = (_pid: number) => {};
  const reported = new Promise<number>(resolve => {
    resolvePid = resolve;
  });
  const db: Parameters<typeof claimManualRequestLabel>[0] = {
    transaction: (run =>
      client.db.transaction(async tx => {
        resolvePid(await backendPid(tx));
        return run(tx);
      })) as (typeof client.db)['transaction'],
  };
  function pid(operation: Promise<unknown>) {
    return Promise.race([
      reported,
      operation.then(() => {
        throw new Error('operation ended without starting a transaction');
      }),
    ]);
  }
  return { db, pid };
}

/**
 * Runs `run` on its own pooled connection. If it throws, the connection is destroyed rather than
 * returned to the pool, which ends its transaction and releases its locks, and `cleanup` then
 * settles the work that was waiting on it, so a failed wait cannot leave `afterAll` hanging.
 */
async function withConnection(
  run: (connection: PoolClient) => Promise<void>,
  cleanup: () => Promise<void>
) {
  let connection: PoolClient | undefined;
  let failed = true;
  try {
    connection = await connectPooled();
    await run(connection);
    failed = false;
  } finally {
    connection?.release(failed);
    await cleanup();
  }
}

/**
 * Ends any open transaction synchronously before releasing back to the pool. If ROLLBACK fails,
 * destroys the connection and waits for Postgres to exit its backend so subsequent
 * pg_stat_activity checks cannot observe an async TCP teardown still in `idle in transaction`.
 */
async function rollbackAndRelease(connection: PoolClient | undefined, pid: number | undefined) {
  if (!connection) return;
  let rolledBack = false;
  try {
    await connection.query('ROLLBACK');
    rolledBack = true;
  } catch {
    // Destroy below so Postgres tears down the session and releases any locks.
  }
  connection.release(!rolledBack);
  if (!rolledBack && pid !== undefined) {
    await waitForBackendExit(pid);
  }
}

async function waitForBackendExit(pid: number, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await client.db.execute<{ active: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1
        FROM pg_stat_activity
        WHERE pid = ${pid}
          AND datname = current_database()
      ) AS active
    `);
    if (!rows[0]?.active) return;
    if (Date.now() >= deadline) {
      throw new Error(`backend ${pid} remained in pg_stat_activity after connection destroy`);
    }
    await new Promise(resolve => setTimeout(resolve, WAIT_POLL_MS));
  }
}

/** Waits for each pending promise to settle, ignoring its outcome. */
async function settle(...pending: (Promise<unknown> | undefined)[]) {
  await Promise.allSettled(pending.filter(promise => promise !== undefined));
}

/**
 * Resolves once backend `waiter`, in this database, waits on a lock of the given kind that
 * backend `holder` holds. Another backend waiting on the same kind of lock does not count.
 */
async function waitForWait(
  waiter: number,
  holder: number,
  waitEvent: 'advisory' | 'transactionid',
  timeoutMs = WAIT_TIMEOUT_MS
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows } = await client.db.execute<{ waiting: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1
        FROM pg_stat_activity
        WHERE pid = ${waiter}
          AND datname = current_database()
          AND wait_event_type = 'Lock'
          AND wait_event = ${waitEvent}
          AND ${holder}::int = ANY (pg_blocking_pids(pid))
      ) AS waiting
    `);
    if (rows[0]?.waiting) return;
    if (Date.now() >= deadline) {
      throw new Error(`backend ${waiter} never waited on a ${waitEvent} lock held by ${holder}`);
    }
    await new Promise(resolve => setTimeout(resolve, WAIT_POLL_MS));
  }
}
