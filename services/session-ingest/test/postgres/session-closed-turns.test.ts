import type * as DbClient from '@kilocode/db/client';
import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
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
import { autoTurnClose, legacyClose, manualTurnClose } from '../../src/test-fixtures/session-close';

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
});

afterAll(async () => {
  if (client) await client.pool.end();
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
    .orderBy(asc(session_closed_turns.kilo_user_id), asc(session_closed_turns.turn_message_id));

describe('recordClosedTurns', () => {
  it('inserts duplicate same-batch closes once and keeps distinct starting turns', async () => {
    const first = turn(autoTurnClose);
    const second = { ...first, turnMessageId: 'msg_next', reason: 'superseded' as const };
    await expect(recordClosedTurns(url, userA, sessionA, [first, first, second])).resolves.toBe(2);
    const stored = await rows();
    expect(stored.map(row => row.turn_message_id)).toEqual(['msg_next', 'msg_start']);
    expect(stored[0].reason).toBe('superseded');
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
    let statements = 0;
    const db = client.db;
    vi.mocked(getWorkerDb).mockReturnValueOnce({
      transaction: (run: (tx: unknown) => Promise<unknown>) =>
        db.transaction(tx =>
          run(
            new Proxy(tx, {
              get(target, property) {
                const value: unknown = Reflect.get(target, property);
                if (property === 'execute') statements++;
                return typeof value === 'function' ? value.bind(target) : value;
              },
            })
          )
        ),
    } as never);
    await expect(recordClosedTurns(url, userA, sessionA, [...many, repeat])).resolves.toBe(
      many.length
    );
    expect(statements).toBe(3);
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

  it('keeps child closes separate and continuation IDs on their starting turn', async () => {
    await client.db.execute(sql`UPDATE cli_sessions_v2 SET parent_session_id = ${sessionA}
      WHERE session_id = ${sessionB} AND kilo_user_id = ${userB}`);
    await recordClosedTurns(url, userB, sessionA, [turn(autoTurnClose)]);
    await recordClosedTurns(url, userB, sessionB, [turn(autoTurnClose)]);
    const stored = await rows();
    expect(stored).toHaveLength(2);
    expect(stored.map(row => row.session_id).sort()).toEqual([sessionA, sessionB].sort());
    expect(
      stored.every(row => row.continuation_message_ids.join(',') === 'msg_compaction,msg_subtask')
    ).toBe(true);
  });

  it('stores missing model and Auto as unknown without fabricating a selection', async () => {
    const minimal = turn({
      type: 'session_close',
      data: { reason: 'superseded', turnId: 'msg_minimal' },
    });
    await recordClosedTurns(url, userA, sessionA, [minimal]);
    expect(await rows()).toEqual([
      expect.objectContaining({ requested_model: null, auto: null, continuation_message_ids: [] }),
    ]);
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

  it('counts a replayed close once and keeps the first row', async () => {
    await recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)]);
    const replay = { ...turn(autoTurnClose, t0 + 60_000), reason: 'error' as const };
    await expect(recordClosedTurns(url, userA, sessionA, [replay, replay])).resolves.toBe(0);
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0].reason).toBe('completed');
    expect(new Date(stored[0].closed_at).getTime()).toBe(t0);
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

  it('records nothing for a session the user does not own', async () => {
    await expect(recordClosedTurns(url, userA, sessionB, [turn(autoTurnClose)])).resolves.toBe(0);
    expect(await rows()).toEqual([]);
  });

  it('records nothing for a close from an older producer', async () => {
    expect(closedTurnFromItem(SessionItemSchema.parse(legacyClose), t0)).toBeUndefined();
    await expect(recordClosedTurns(url, userA, sessionA, [])).resolves.toBe(0);
    expect(await rows()).toEqual([]);
  });

  it('reads one organization over a close-time window through the org index', async () => {
    await recordClosedTurns(url, userA, sessionA, [
      turn(autoTurnClose, t0),
      turn(manualTurnClose, t0 + 3_600_000),
    ]);
    await recordClosedTurns(url, userB, sessionB, [turn(autoTurnClose, t0)]);
    const window = await client.db
      .select({ turn: session_closed_turns.turn_message_id })
      .from(session_closed_turns)
      .where(
        and(
          eq(session_closed_turns.organization_id, orgA),
          gte(session_closed_turns.closed_at, new Date(t0).toISOString()),
          lt(session_closed_turns.closed_at, new Date(t0 + 60_000).toISOString())
        )
      );
    expect(window).toEqual([{ turn: 'msg_start' }]);

    await client.db.execute(sql`SET enable_seqscan = off`);
    const plan = await client.db.execute(sql`
      EXPLAIN SELECT turn_message_id FROM session_closed_turns
      WHERE organization_id = ${orgA}::uuid AND closed_at >= now() - interval '1 day'
    `);
    await client.db.execute(sql`RESET enable_seqscan`);
    expect(JSON.stringify(plan.rows)).toContain('IDX_session_closed_turns_org_closed_at');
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
    await recordClosedTurns(url, userA, sessionA, [turn(autoTurnClose)]);
    await client.db.execute(
      sql`DELETE FROM cli_sessions_v2 WHERE session_id = ${sessionA} AND kilo_user_id = ${userA}`
    );
    expect(await rows()).toEqual([]);
  });
});
