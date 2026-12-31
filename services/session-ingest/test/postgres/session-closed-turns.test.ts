import type * as DbClient from '@kilocode/db/client';
import { asc, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, getWorkerDb: vi.fn() };
});

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import { session_closed_turns } from '@kilocode/db/schema';
import {
  CLOSED_TURN_INSERT_BATCH_SIZE,
  ClosedTurnWriteError,
  closedTurnFromItem,
  recordClosedTurns,
  type ClosedTurn,
} from '../../src/ingest/closed-turns';
import { SessionItemSchema } from '../../src/types/session-sync';
import { autoTurnClose, manualTurnClose } from '../../src/test-fixtures/session-close';

// Requires a local database with the shared migrations applied. Every fixture and
// read is scoped to the users below, so other suites may share the database.
const userA = 'oauth/closed-turns-user-a';
const userB = 'oauth/closed-turns-user-b';
const orgA = '55555555-5555-4555-8555-555555555555';
const orgB = '66666666-6666-4666-8666-666666666666';
const sessionA = 'ses_closedturnsaaaaaaaaaaaa01';
const sessionB = 'ses_closedturnsbbbbbbbbbbbb01';
const url = 'postgres://unused';
const t0 = Date.UTC(2026, 10, 27, 12, 0, 0);

let client: ReturnType<typeof createDrizzleClient>;
// Connections that hold row locks while the client above runs recordClosedTurns.
let holder: ReturnType<typeof createDrizzleClient>;

const turn = (item: unknown, closedAt = t0): ClosedTurn => {
  const result = closedTurnFromItem(SessionItemSchema.parse(item), closedAt);
  if (!result) throw new Error('fixture has no turn');
  return result;
};

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local migrated test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('Closed-turn tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  holder = createDrizzleClient({ connectionString, poolConfig: { max: 3 }, ssl: false });
});

afterAll(async () => {
  if (client) await client.pool.end();
  if (holder) await holder.pool.end();
});

beforeEach(async () => {
  const statements = [
    sql`DELETE FROM organization_memberships WHERE kilo_user_id IN (${userA}, ${userB})`,
    sql`DELETE FROM cli_sessions_v2 WHERE kilo_user_id IN (${userA}, ${userB})`,
    sql`DELETE FROM kilocode_users WHERE id IN (${userA}, ${userB})`,
    sql`DELETE FROM organizations WHERE id IN (${orgA}::uuid, ${orgB}::uuid)`,
    sql`INSERT INTO kilocode_users (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id)
        VALUES (${userA}, 'a@closed-turns.test', 'A', '', 'cus_closed_a'),
               (${userB}, 'b@closed-turns.test', 'B', '', 'cus_closed_b')`,
    sql`INSERT INTO organizations (id, name) VALUES (${orgA}::uuid, 'Org A'), (${orgB}::uuid, 'Org B')`,
    sql`INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
        VALUES (${orgA}::uuid, ${userA}, 'owner'), (${orgB}::uuid, ${userB}, 'owner')`,
    sql`INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, organization_id, created_on_platform)
        VALUES (${sessionA}, ${userA}, ${orgA}::uuid, 'cli'),
               (${sessionB}, ${userB}, ${orgB}::uuid, 'cli'),
               (${sessionA}, ${userB}, NULL, 'cli')`,
  ];
  for (const statement of statements) await client.db.execute(statement);
});

const rows = () =>
  client.db
    .select()
    .from(session_closed_turns)
    .where(inArray(session_closed_turns.kilo_user_id, [userA, userB]))
    .orderBy(
      asc(session_closed_turns.kilo_user_id),
      asc(session_closed_turns.turn_message_id),
      asc(session_closed_turns.session_id)
    );

async function backendPid(query: (text: string) => Promise<{ rows: unknown[] }>) {
  const { rows } = await query('SELECT pg_backend_pid() AS pid');
  return (rows[0] as { pid: number }).pid;
}

/** Waits until the backend is queued behind a row lock another connection holds. */
async function waitUntilBlocked(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { rows } = await holder.pool.query(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
      [pid]
    );
    if (rows[0]?.wait_event_type === 'Lock') return;
    if (Date.now() > deadline) throw new Error(`backend ${pid} never waited on a lock`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function track<T>(promise: Promise<T>) {
  const tracked = { promise, settled: false };
  void promise.then(
    () => (tracked.settled = true),
    () => (tracked.settled = true)
  );
  return tracked;
}

describe('recordClosedTurns', () => {
  it('keeps the first close per turn within a batch and across replays', async () => {
    const first = turn(autoTurnClose);
    const second = { ...first, turnMessageId: 'msg_next', reason: 'superseded' as const };
    await expect(recordClosedTurns(url, userA, sessionA, [first, first, second])).resolves.toBe(2);
    const replay = { ...turn(autoTurnClose, t0 + 60_000), reason: 'error' as const };
    await expect(recordClosedTurns(url, userA, sessionA, [replay, replay])).resolves.toBe(0);
    const stored = await rows();
    expect(stored.map(row => [row.turn_message_id, row.reason])).toEqual([
      ['msg_next', 'superseded'],
      ['msg_start', 'completed'],
    ]);
    expect(new Date(stored[1].closed_at).getTime()).toBe(t0);
  });

  it('writes more closes than one statement holds and keeps the first close per turn', async () => {
    const base = turn(autoTurnClose);
    const many = Array.from({ length: CLOSED_TURN_INSERT_BATCH_SIZE * 2 + 1 }, (_, index) => ({
      ...base,
      turnMessageId: `msg_batch_${String(index).padStart(4, '0')}`,
      continuationMessageIds: index % 2 === 0 ? [] : [`msg_cont_${index}`],
      requestedModel: index % 3 === 0 ? null : base.requestedModel,
      auto: index % 5 === 0 ? null : base.auto,
    }));
    // The repeat is removed before batching, so only its first close is written.
    const repeat = { ...many[0], reason: 'error' as const, closedAt: t0 + 60_000 };
    await expect(recordClosedTurns(url, userA, sessionA, [...many, repeat])).resolves.toBe(
      many.length
    );
    const stored = await rows();
    expect(stored).toHaveLength(many.length);
    expect(stored[0]).toMatchObject({
      turn_message_id: 'msg_batch_0000',
      reason: 'completed',
      organization_id: orgA,
      requested_model: null,
      auto: null,
      continuation_message_ids: [],
    });
    expect(new Date(stored[0].closed_at).getTime()).toBe(t0);
    expect(stored[1]).toMatchObject({
      turn_message_id: 'msg_batch_0001',
      requested_model: base.requestedModel,
      auto: true,
      continuation_message_ids: ['msg_cont_1'],
    });
    await expect(recordClosedTurns(url, userA, sessionA, many)).resolves.toBe(0);
  });

  it('enforces the expected organization and current membership on scoped closes', async () => {
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)], orgB)
    ).resolves.toBe(0);
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)], null)
    ).resolves.toBe(0);
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)], orgA)
    ).resolves.toBe(1);
    await client.db.execute(
      sql`DELETE FROM organization_memberships WHERE organization_id = ${orgA}::uuid AND kilo_user_id = ${userA}`
    );
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(manualTurnClose)], orgA)
    ).resolves.toBe(0);
    expect(await rows()).toHaveLength(1);
  });

  it('does not accept an unscoped close after the session organization membership ends', async () => {
    await client.db.execute(
      sql`DELETE FROM organization_memberships WHERE organization_id = ${orgA}::uuid AND kilo_user_id = ${userA}`
    );
    await expect(recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)])).resolves.toBe(0);
    expect(await rows()).toEqual([]);
  });

  it('does not accept a scoped close after the account is blocked', async () => {
    await client.db.execute(
      sql`UPDATE kilocode_users SET blocked_reason = 'test blocked' WHERE id = ${userA}`
    );
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)], orgA)
    ).resolves.toBe(0);
    await expect(recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)])).resolves.toBe(0);
    expect(await rows()).toEqual([]);
  });

  it('records a personal scoped close only for its owner', async () => {
    await expect(
      recordClosedTurns(url, userB, sessionA, [turn(autoTurnClose)], null)
    ).resolves.toBe(1);
    expect(await rows()).toEqual([
      expect.objectContaining({ kilo_user_id: userB, organization_id: null }),
    ]);
  });

  it('saves every field of a producer close and the session organization', async () => {
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose), turn(manualTurnClose)])
    ).resolves.toBe(2);
    expect(await rows()).toEqual([
      expect.objectContaining({
        session_id: sessionA,
        kilo_user_id: userA,
        turn_message_id: 'msg_start',
        organization_id: orgA,
        reason: 'completed',
        requested_model: { providerID: 'kilo', modelID: 'kilo-auto/free' },
        auto: true,
        continuation_message_ids: ['msg_compaction', 'msg_subtask'],
      }),
      expect.objectContaining({
        turn_message_id: 'msg_turn_manual_0001',
        reason: 'interrupted',
        requested_model: { providerID: 'anthropic', modelID: 'claude-sonnet-4.5', variant: 'high' },
        auto: false,
        continuation_message_ids: [],
      }),
    ]);
    const [first] = await rows();
    expect(new Date(first.closed_at).getTime()).toBe(t0);
  });

  it('saves a close whose requested model has a C1 control without the model', async () => {
    const close = {
      ...manualTurnClose,
      data: { ...manualTurnClose.data, requestedModel: { providerID: 'kilo', modelID: 'm\u0085' } },
    };
    await expect(recordClosedTurns(url, userA, sessionA, [turn(close)])).resolves.toBe(1);
    expect(await rows()).toEqual([
      expect.objectContaining({
        turn_message_id: 'msg_turn_manual_0001',
        reason: 'interrupted',
        requested_model: null,
        auto: false,
      }),
    ]);
  });

  it('saves a batch whose first close has a lone surrogate in its requested model', async () => {
    const payload = JSON.stringify({
      ...manualTurnClose,
      data: { ...manualTurnClose.data, requestedModel: { providerID: 'kilo', modelID: 'mSURR' } },
    }).replace('mSURR', 'm\\ud800');
    const lone = JSON.parse(payload) as unknown;
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(lone), turn(autoTurnClose)])
    ).resolves.toBe(2);
    expect(await rows()).toEqual([
      expect.objectContaining({
        turn_message_id: 'msg_start',
        requested_model: { providerID: 'kilo', modelID: 'kilo-auto/free' },
      }),
      expect.objectContaining({
        turn_message_id: 'msg_turn_manual_0001',
        reason: 'interrupted',
        requested_model: null,
      }),
    ]);
  });

  it('keeps the same turn id separate per user and session', async () => {
    await recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)]);
    await recordClosedTurns(url, userB, sessionA, [turn(autoTurnClose)]);
    await recordClosedTurns(url, userB, sessionB, [turn(autoTurnClose)]);
    const stored = await rows();
    expect(stored.map(r => [r.kilo_user_id, r.session_id, r.organization_id])).toEqual([
      [userA, sessionA, orgA],
      [userB, sessionA, null],
      [userB, sessionB, orgB],
    ]);
  });

  it('records nothing for a session the user does not own, and logs the refusal', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(recordClosedTurns(url, userA, sessionB, [turn(autoTurnClose)])).resolves.toBe(0);
    expect(info).toHaveBeenCalledWith({
      event: 'closed_turns_not_recorded',
      reason: 'upload_access_refused',
    });
    info.mockRestore();
    expect(await rows()).toEqual([]);
  });

  it('reports a failed write without the producer values the driver puts in its message', async () => {
    const rejected = {
      ...turn(autoTurnClose),
      requestedModel: { providerID: 'kilo', modelID: 'secret-model\u0000' },
    };
    const error = await recordClosedTurns(url, userA, sessionA, [rejected]).catch(e => e);
    expect(error).toBeInstanceOf(ClosedTurnWriteError);
    expect(error.code).toBe('22P05');
    expect(JSON.stringify({ message: error.message, error })).not.toContain('secret-model');
    expect(error.message).not.toContain('msg_start');
  });

  it('removes closed turns with their session', async () => {
    await expect(recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)])).resolves.toBe(1);
    expect(await rows()).toHaveLength(1);
    await client.db.execute(
      sql`DELETE FROM cli_sessions_v2 WHERE session_id = ${sessionA} AND kilo_user_id = ${userA}`
    );
    expect(await rows()).toEqual([]);
  });
});

describe('closes committed before a scoped upload was refused', () => {
  // The queue writes these with the upload's organization after the DO refused a later chunk.
  it('records them once after a same-organization revision change', async () => {
    const revision = sql`SELECT ingest_scope_revision AS revision FROM cli_sessions_v2
                         WHERE session_id = ${sessionA} AND kilo_user_id = ${userA}`;
    const before = (await client.db.execute(revision)).rows[0];
    await client.db.execute(
      sql`UPDATE cli_sessions_v2 SET cloud_agent_session_scope_id = 'scope_closed_turns'
          WHERE session_id = ${sessionA} AND kilo_user_id = ${userA}`
    );
    const after = (await client.db.execute(revision)).rows[0];
    expect(after.revision).toEqual(expect.any(String));
    expect(after.revision).not.toEqual(before.revision);
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)], orgA)
    ).resolves.toBe(1);
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose, t0 + 60_000)], orgA)
    ).resolves.toBe(0);
    const stored = await rows();
    expect(stored.map(row => [row.turn_message_id, row.organization_id])).toEqual([
      ['msg_start', orgA],
    ]);
    expect(new Date(stored[0].closed_at).getTime()).toBe(t0);
  });

  it.each([
    [
      'the session moved to another organization',
      sql`UPDATE cli_sessions_v2 SET organization_id = ${orgB}::uuid
          WHERE session_id = ${sessionA} AND kilo_user_id = ${userA}`,
    ],
    [
      'the membership was revoked',
      sql`DELETE FROM organization_memberships
          WHERE organization_id = ${orgA}::uuid AND kilo_user_id = ${userA}`,
    ],
  ])('records nothing when %s', async (_name, change) => {
    await client.db.execute(
      sql`INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
          VALUES (${orgB}::uuid, ${userA}, 'member')`
    );
    await client.db.execute(change);
    await expect(
      recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)], orgA)
    ).resolves.toBe(0);
    expect(await rows()).toEqual([]);
  });
});

describe('recordClosedTurns against concurrent writers', () => {
  it.each([
    ['records the organization a concurrent move commits', 'COMMIT', orgB],
    ['keeps the original organization when the move rolls back', 'ROLLBACK', orgA],
  ] as const)('%s', async (_name, end, expected) => {
    await client.db.execute(
      sql`INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
          VALUES (${orgB}::uuid, ${userA}, 'member')`
    );
    const ingestPid = await backendPid(text => client.pool.query(text));
    const mover = await holder.pool.connect();
    try {
      await mover.query('BEGIN');
      await mover.query(
        'UPDATE cli_sessions_v2 SET organization_id = $1 WHERE session_id = $2 AND kilo_user_id = $3',
        [orgB, sessionA, userA]
      );
      const recorded = track(recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)]));
      await waitUntilBlocked(ingestPid);
      expect(recorded.settled).toBe(false);
      await mover.query(end);
      await expect(recorded.promise).resolves.toBe(1);
    } finally {
      await mover.query('ROLLBACK');
      mover.release();
    }
    expect((await rows()).map(row => row.organization_id)).toEqual([expected]);
  });

  async function beginErasure(eraser: {
    query: (text: string, values?: unknown[]) => Promise<unknown>;
  }) {
    await eraser.query('BEGIN');
    await eraser.query('SELECT id FROM kilocode_users WHERE id = $1 FOR UPDATE', [userA]);
    await eraser.query("UPDATE kilocode_users SET blocked_reason = 'erased' WHERE id = $1", [
      userA,
    ]);
    await eraser.query('DELETE FROM session_closed_turns WHERE kilo_user_id = $1', [userA]);
  }

  it('records nothing for an ingest that waits on an account erasure', async () => {
    const ingestPid = await backendPid(text => client.pool.query(text));
    const eraser = await holder.pool.connect();
    try {
      await beginErasure(eraser);
      const recorded = track(recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)]));
      await waitUntilBlocked(ingestPid);
      expect(recorded.settled).toBe(false);
      await eraser.query('COMMIT');
      await expect(recorded.promise).resolves.toBe(0);
    } finally {
      await eraser.query('ROLLBACK');
      eraser.release();
    }
    expect(await rows()).toEqual([]);
  });

  it('makes an account erasure wait for an ingest that holds the account, then removes its row', async () => {
    const ingestPid = await backendPid(text => client.pool.query(text));
    const sessionLock = await holder.pool.connect();
    const eraser = await holder.pool.connect();
    try {
      // Holding the session row stops the ingest after it has taken the account lock.
      await sessionLock.query('BEGIN');
      await sessionLock.query(
        'SELECT 1 FROM cli_sessions_v2 WHERE session_id = $1 AND kilo_user_id = $2 FOR UPDATE',
        [sessionA, userA]
      );
      const recorded = track(recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)]));
      await waitUntilBlocked(ingestPid);
      const eraserPid = await backendPid(text => eraser.query(text));
      const erasure = track(beginErasure(eraser).then(() => eraser.query('COMMIT')));
      await waitUntilBlocked(eraserPid);
      expect(erasure.settled).toBe(false);
      await sessionLock.query('ROLLBACK');
      await expect(recorded.promise).resolves.toBe(1);
      await erasure.promise;
    } finally {
      await sessionLock.query('ROLLBACK');
      await eraser.query('ROLLBACK');
      sessionLock.release();
      eraser.release();
    }
    expect(await rows()).toEqual([]);
  });
});

describe('concurrent opposite-order closed-turn writes', () => {
  it('records overlapping turns once without an opposite-order deadlock', async () => {
    const connectionString = process.env.POSTGRES_URL;
    if (!connectionString) {
      throw new Error('Set POSTGRES_URL to a local migrated test database');
    }
    // Two single-connection clients so the ingests run on separate backends and can
    // genuinely race through their inserts at the same instant.
    const a = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
    const b = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
    const dbs = [a.db, b.db];
    let next = 0;
    vi.mocked(getWorkerDb).mockImplementation(() => dbs[next++ % dbs.length]);
    try {
      const turnA = turn(autoTurnClose);
      const turnB = turn(manualTurnClose);
      const pidA = await backendPid(text => a.pool.query(text));
      const pidB = await backendPid(text => b.pool.query(text));

      const mover = await holder.pool.connect();
      try {
        // Hold the session row so both ingests queue together, then wake and race
        // their inserts the moment the hold commits.
        await mover.query('BEGIN');
        await mover.query(
          'SELECT 1 FROM cli_sessions_v2 WHERE session_id = $1 AND kilo_user_id = $2 FOR UPDATE',
          [sessionA, userA]
        );

        const descending = track(recordClosedTurns(url, userA, sessionA, [turnB, turnA]));
        const ascending = track(recordClosedTurns(url, userA, sessionA, [turnA, turnB]));

        await waitUntilBlocked(pidA);
        await waitUntilBlocked(pidB);
        expect(descending.settled).toBe(false);
        expect(ascending.settled).toBe(false);

        await mover.query('COMMIT');
        // Opposite report order must not surface as a Postgres 40P01 deadlock; one
        // writer inserts both rows and the other's conflicts do nothing.
        const [first, second] = await Promise.all([descending.promise, ascending.promise]);
        expect(first + second).toBe(2);
      } finally {
        await mover.query('ROLLBACK').catch(() => undefined);
        mover.release();
      }

      const stored = await rows();
      expect(stored.map(row => row.turn_message_id)).toEqual(['msg_start', 'msg_turn_manual_0001']);
    } finally {
      vi.mocked(getWorkerDb).mockReturnValue(client.db);
      await a.pool.end();
      await b.pool.end();
    }
  });
});
