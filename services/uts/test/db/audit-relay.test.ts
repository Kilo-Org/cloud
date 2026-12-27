import {
  decodeAuditBatch,
  encodePrevalidatedAuditBatchJson,
  type AuditBatch,
  type AuditEvent,
} from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PARTITION_RUNWAY_DAYS } from '../../src/audit/maintenance';
import {
  PARTITION_LEAD_DAYS,
  identityStoreOutbox,
  maintainAuditPartitions,
  maintainRows,
  partitionRunwayDays,
  unrelayedAges,
} from '../../src/audit/outbox';
import {
  auditStreamName,
  relayShard,
  type AuditOutbox,
  type OutboxRead,
  type RelayBatch,
} from '../../src/audit/relay';
import {
  IdentityStore,
  IdentityStoreError,
  type IdentityStore as IdentityStoreType,
  withIdentityStore,
} from '../../src/db/client';
import {
  TestDatabase,
  assertMigrationSeededAuditRunway,
  auditEvent,
  fillAuditPartitions,
  insertAudit,
  pinnedIdentityStore,
  withUtcDayTransaction,
} from './harness';

const INVALID_PARAMETER = '22023';

let db: TestDatabase;
let app: pg.Client;
let owner: pg.Client;
let outbox: AuditOutbox;

beforeAll(async () => {
  db = await TestDatabase.create();
  app = await db.connect('uts_app_a');
  owner = await db.connectAsOwner();
  outbox = identityStoreOutbox(new IdentityStore(app));
});
afterAll(() => db.drop());

function withStore<Result>(work: (store: IdentityStoreType) => Promise<Result>): Promise<Result> {
  return withIdentityStore(db.url('uts_app_b'), { waitUntil: () => undefined }, work);
}

/** Inserts audit rows until `count` of them landed in `shard`; returns their event ids in order. */
async function insertIntoShard(client: pg.Client, shard: number, count: number): Promise<string[]> {
  const ids: string[] = [];
  while (ids.length < count) {
    const event = auditEvent();
    const row = await insertAudit(client, event);
    if (row.shard === shard) ids.push(event.id);
  }
  return ids;
}

/** The audit relay service's archive of one stream, as in the unit test's sink. */
function archive(stream: string) {
  const events: string[] = [];
  const batches: AuditBatch[] = [];
  return {
    events,
    batches,
    async send(batch: RelayBatch): Promise<void> {
      const decoded = await decodeAuditBatch(await encodePrevalidatedAuditBatchJson(batch));
      expect(decoded.stream).toBe(stream);
      expect(decoded.fromSeq).toBeLessThanOrEqual(events.length + 1);
      batches.push(decoded);
      decoded.events.forEach((item, offset) => {
        const seq = decoded.fromSeq + offset;
        if (seq <= events.length) expect(item.id).toBe(events[seq - 1]);
        else events.push(item.id);
      });
    },
  };
}

function eventOf(row: { event: string }): AuditEvent {
  return JSON.parse(row.event) as AuditEvent;
}

/** Relays one shard until a run finds nothing eligible; other test files' writes can hold the horizon. */
async function relayUntilIdle(
  outbox: AuditOutbox,
  shard: number,
  send: (batch: RelayBatch) => Promise<void>
) {
  const stream = auditStreamName('development', shard);
  for (;;) {
    const result = await relayShard({ outbox, shard, stream, send });
    if (result.status === 'idle' || result.status === 'waiting_horizon') return;
  }
}

describe('audit outbox relay against the identity store', () => {
  it('holds back rows behind an open transaction and relays them in transaction order once it commits', async () => {
    const shard = 1;
    const stream = auditStreamName('development', shard);
    const sink = archive(stream);
    const early = await db.connect('uts_app_a');

    // An open transaction takes its id with its first row, before the rows committed below.
    await early.query('BEGIN');
    const held = await insertIntoShard(early, shard, 1);
    const committed = await insertIntoShard(app, shard, 5);

    await withStore(async store => {
      const result = await relayShard({
        outbox: identityStoreOutbox(store),
        shard,
        stream,
        send: batch => sink.send(batch),
      });
      expect(result).toEqual({ status: 'waiting_horizon', sent: 0 });
    });

    await early.query('COMMIT');
    await vi.waitFor(
      async () => {
        await withStore(store =>
          relayUntilIdle(identityStoreOutbox(store), shard, batch => sink.send(batch))
        );
        expect(sink.events).toEqual([...held, ...committed]);
      },
      { timeout: 30_000, interval: 200 }
    );
  }, 35_000);

  it('relays every row once across a send failure and a stop after the send', async () => {
    const shard = 2;
    const stream = auditStreamName('development', shard);
    const sink = archive(stream);
    await insertIntoShard(app, shard, 40);
    // Earlier tests left rows in this shard too; the relay owes every row of the shard.
    const shardIds = async () =>
      (
        await owner.query<{ event_id: string }>(
          'SELECT event_id FROM uts.audit_events WHERE shard = $1 ORDER BY txid, id',
          [shard]
        )
      ).rows.map(row => row.event_id);
    const ids = await shardIds();

    await vi.waitFor(
      async () => {
        const read = await withStore(store => identityStoreOutbox(store).read(shard, 500));
        expect(read.status === 'rows' ? read.rows.length : 0).toBe(ids.length);
      },
      { timeout: 30_000, interval: 200 }
    );

    // The queue refuses: nothing moves.
    await withStore(async store => {
      await expect(
        relayShard({
          outbox: identityStoreOutbox(store),
          shard,
          stream,
          send: async () => {
            throw new Error('queue unavailable');
          },
        })
      ).rejects.toThrow('queue unavailable');
    });

    // The queue takes the batch and the watermark write never happens.
    await withStore(async store => {
      const outbox = identityStoreOutbox(store);
      const stopped: AuditOutbox = {
        read: (s, limit) => outbox.read(s, limit),
        advance: async () => {
          throw new Error('stopped');
        },
      };
      await expect(
        relayShard({ outbox: stopped, shard, stream, send: batch => sink.send(batch) })
      ).rejects.toThrow('stopped');
    });

    await insertIntoShard(app, shard, 3);
    const all = await shardIds();
    await vi.waitFor(
      async () => {
        await withStore(store =>
          relayUntilIdle(identityStoreOutbox(store), shard, batch => sink.send(batch))
        );
        expect(sink.events).toEqual(all);
      },
      { timeout: 30_000, interval: 200 }
    );
    // The batch the queue took before the stop is sent again from sequence 1.
    expect(sink.batches[0]).toMatchObject({ fromSeq: 1, toSeq: ids.length });
    expect(sink.batches[1].fromSeq).toBe(1);
    const watermark = await owner.query<{ last_seq: bigint }>(
      'SELECT last_seq FROM uts.audit_relay_watermarks WHERE shard = $1',
      [shard]
    );
    expect(watermark.rows[0].last_seq).toBe(BigInt(all.length));
  }, 35_000);

  it('refuses to move a watermark that another runner moved', async () => {
    const shard = 4;
    await insertIntoShard(app, shard, 1);
    const moved = await withStore(store =>
      identityStoreOutbox(store).advance(shard, 99n, { txid: 1n, id: 1n, seq: 100n })
    );
    expect(moved).toBe(false);
  });

  it('reports the age of a shard first unrelayed row', async () => {
    const shard = 5;
    await insertIntoShard(app, shard, 1);
    const createdAt = (
      await owner.query<{ created_at: Date }>(`SELECT now() - interval '90 seconds' AS created_at`)
    ).rows[0].created_at;
    await owner.query(
      `SELECT 1 FROM uts.audit_partition_maintenance_at($1, 1) WHERE action = 'created'`,
      [createdAt]
    );
    await owner.query(`UPDATE uts.audit_events SET created_at = $1 WHERE shard = $2`, [
      createdAt,
      shard,
    ]);
    const ages = await withStore(store => unrelayedAges(store));
    const age = ages.find(entry => entry.shard === shard)?.ageSeconds ?? 0;
    expect(age).toBeGreaterThan(60);
  });

  it('runs partition and OAuth maintenance through the app login', async () => {
    await assertMigrationSeededAuditRunway(await db.connect());
    const login = await db.connect('uts_app_b');
    try {
      await withUtcDayTransaction(login, async day => {
        await fillAuditPartitions(owner, day, PARTITION_LEAD_DAYS);
        const store = pinnedIdentityStore(login);
        const steps = await maintainAuditPartitions(store);
        expect(steps.filter(step => step.action !== 'kept_unrelayed')).toEqual([]);
        expect(PARTITION_LEAD_DAYS).toBe(7);
        expect(PARTITION_RUNWAY_DAYS).toBe(8);
        expect(await partitionRunwayDays(store)).toBe(PARTITION_RUNWAY_DAYS);
        const kinds = await maintainRows(store, 'oauth_rows');
        expect(kinds.map(row => row.kind).sort()).toEqual([
          'authorization_codes',
          'backchannel_logout_tokens',
          'blocked_client_families',
          'dpop_proofs',
          'pushed_authorization_requests',
          'revocations',
          'third_party_refresh_tokens',
          'third_party_rotated_tokens',
        ]);
      });
    } finally {
      await login.end();
    }
  });
});

describe('the relay watermark advance', () => {
  /**
   * Every row of `shard` past its watermark, oldest first, once all of them are below the horizon.
   * Earlier tests leave rows in every shard, so the count is read, not assumed.
   */
  async function finalRows(shard: number) {
    return await vi.waitFor(
      async () => {
        const result = await app.query<{ txid: bigint; id: bigint; final: boolean }>(
          `SELECT event.txid, event.id,
             event.txid < pg_snapshot_xmin(pg_current_snapshot()) AS final
           FROM uts.audit_relay_watermarks AS watermark
           JOIN uts.audit_events AS event ON event.shard = watermark.shard
             AND (event.txid, event.id) > (watermark.last_txid, watermark.last_id)
           WHERE watermark.shard = $1
           ORDER BY event.txid, event.id`,
          [shard]
        );
        expect(result.rows.every(row => row.final)).toBe(true);
        return result.rows;
      },
      { timeout: 30_000, interval: 200 }
    );
  }

  async function advance(
    shard: number,
    fromSeq: number,
    to: { txid: bigint; id: bigint },
    toSeq: number
  ) {
    const advanced = await outbox.advance(shard, BigInt(fromSeq), {
      txid: to.txid,
      id: to.id,
      seq: BigInt(toSeq),
    });
    return { rows: [{ advanced }] };
  }

  async function advanceState(
    shard: number,
    fromSeq: number,
    to: { txid: bigint; id: bigint },
    toSeq: number
  ): Promise<string> {
    try {
      await advance(shard, fromSeq, to, toSeq);
    } catch (error) {
      if (error instanceof IdentityStoreError && error.sqlState !== undefined) {
        return error.sqlState;
      }
      throw error;
    }
    throw new Error('expected the advance to fail');
  }

  it('refuses a move that skips a row, goes back, targets no final row or moves too far', async () => {
    const shard = 6;
    await insertIntoShard(app, shard, 3);
    const [first, second, third] = await finalRows(shard);

    // Past two rows numbered as one: the skipped row would never be sent.
    expect(await advanceState(shard, 0, second, 1)).toBe(INVALID_PARAMETER);
    // A row that does not exist in the shard.
    expect(await advanceState(shard, 0, { txid: third.txid, id: third.id + 1_000_000n }, 3)).toBe(
      INVALID_PARAMETER
    );
    // More than one batch.
    expect(await advanceState(shard, 0, third, 501)).toBe(INVALID_PARAMETER);

    expect((await advance(shard, 0, first, 1)).rows).toEqual([{ advanced: true }]);
    // Back to the old position, and a stale starting sequence.
    expect(await advanceState(shard, 1, first, 2)).toBe(INVALID_PARAMETER);
    expect((await advance(shard, 0, second, 2)).rows).toEqual([{ advanced: false }]);
    expect((await advance(shard, 1, third, 3)).rows).toEqual([{ advanced: true }]);
  }, 35_000);

  it('refuses a row whose transaction is still open', async () => {
    const shard = 7;
    const open = await db.connect('uts_app_a');
    await open.query('BEGIN');
    try {
      let row = await insertAudit(open, auditEvent());
      while (row.shard !== shard) row = await insertAudit(open, auditEvent());
      expect(await advanceState(shard, 0, row, 1)).toBe(INVALID_PARAMETER);
    } finally {
      await open.query('ROLLBACK');
    }
  });

  it('refuses a committed row behind an older open transaction until that transaction ends', async () => {
    const shard = 7;
    // Session A takes its transaction id first, so it is older than the row B commits.
    const older = await db.connect('uts_app_a');
    await older.query('BEGIN');
    await older.query('SELECT pg_current_xact_id()');
    try {
      await insertIntoShard(app, shard, 1);
      const pending = await owner.query<{ txid: bigint; id: bigint; last_seq: bigint }>(
        `SELECT event.txid, event.id, watermark.last_seq
         FROM uts.audit_relay_watermarks AS watermark
         JOIN uts.audit_events AS event ON event.shard = watermark.shard
           AND (event.txid, event.id) > (watermark.last_txid, watermark.last_id)
         WHERE watermark.shard = $1
         ORDER BY event.txid, event.id`,
        [shard]
      );
      const target = pending.rows[pending.rows.length - 1];
      const fromSeq = Number(target.last_seq);
      const toSeq = fromSeq + pending.rows.length;

      expect(await advanceState(shard, fromSeq, target, toSeq)).toBe(INVALID_PARAMETER);

      await older.query('COMMIT');
      // Other test files' transactions can hold the server-wide horizon a little longer.
      await vi.waitFor(
        async () => {
          expect((await advance(shard, fromSeq, target, toSeq)).rows).toEqual([{ advanced: true }]);
        },
        { timeout: 30_000, interval: 200 }
      );
    } finally {
      await older.query('ROLLBACK').catch(() => undefined);
    }
  }, 35_000);

  it('turns a move without a send into a sequence gap the archive refuses', async () => {
    const shard = 3;
    const stream = auditStreamName('development', shard);
    const sink = archive(stream);
    await insertIntoShard(app, shard, 2);
    const [first] = await finalRows(shard);

    // The row is numbered 1 but never sent, so the next batch starts at 2.
    expect((await advance(shard, 0, first, 1)).rows).toEqual([{ advanced: true }]);
    await withStore(async store => {
      await expect(
        relayShard({
          outbox: identityStoreOutbox(store),
          shard,
          stream,
          send: batch => sink.send(batch),
        })
      ).rejects.toThrow('expected 2 to be less than or equal to 1');
    });
    expect(sink.events).toEqual([]);
  }, 35_000);
});

describe('the single-statement relay advanceAndRead', () => {
  let island: TestDatabase;
  let islandApp: pg.Client;
  let islandOwner: pg.Client;
  let relayOutbox: AuditOutbox;

  beforeAll(async () => {
    island = await TestDatabase.create();
    islandApp = await island.connect('uts_app_a');
    islandOwner = await island.connectAsOwner();
    relayOutbox = identityStoreOutbox(new IdentityStore(islandApp));
  });
  afterAll(() => island.drop());

  beforeEach(async () => {
    await islandOwner.query('DELETE FROM uts.audit_events');
    await islandOwner.query(
      `UPDATE uts.audit_relay_watermarks
       SET last_txid = '0', last_id = 0, last_seq = 0, updated_at = now()`
    );
  });

  type EventRow = { event: AuditEvent; id: bigint; txid: bigint; shard: number };

  /** Inserts audit rows until `count` of them landed in `shard`. */
  async function insertShardRows(shard: number, count: number): Promise<EventRow[]> {
    const rows: EventRow[] = [];
    while (rows.length < count) {
      const event = auditEvent();
      const row = await insertAudit(islandApp, event);
      if (row.shard === shard) rows.push({ event, ...row });
    }
    return rows;
  }

  /** Waits until every row currently in `shard` is below the server-wide transaction horizon. */
  async function waitFinal(shard: number): Promise<void> {
    await vi.waitFor(
      async () => {
        const result = await islandOwner.query<{ pending: boolean }>(
          `SELECT count(*) FILTER (
             WHERE NOT (txid < pg_snapshot_xmin(pg_current_snapshot()))
           ) > 0 AS pending
           FROM uts.audit_events WHERE shard = $1`,
          [shard]
        );
        expect(result.rows[0].pending).toBe(false);
      },
      { timeout: 30_000, interval: 200 }
    );
  }

  async function watermarkSeq(shard: number): Promise<bigint> {
    const result = await islandOwner.query<{ last_seq: bigint }>(
      'SELECT last_seq FROM uts.audit_relay_watermarks WHERE shard = $1',
      [shard]
    );
    return result.rows[0].last_seq;
  }

  function advanceAndRead(
    out: AuditOutbox,
    shard: number,
    fromSeq: bigint,
    to: { txid: bigint; id: bigint; seq: bigint },
    limit = 500
  ): Promise<OutboxRead | false> {
    if (out.advanceAndRead === undefined) throw new Error('advanceAndRead is not defined');
    return out.advanceAndRead(shard, fromSeq, to, limit);
  }

  async function advanceReadState(
    out: AuditOutbox,
    shard: number,
    fromSeq: bigint,
    to: { txid: bigint; id: bigint; seq: bigint },
    limit = 500
  ): Promise<string> {
    try {
      await advanceAndRead(out, shard, fromSeq, to, limit);
    } catch (error) {
      if (error instanceof IdentityStoreError && error.sqlState !== undefined) {
        return error.sqlState;
      }
      throw error;
    }
    throw new Error('expected advanceAndRead to fail');
  }

  it('moves the watermark and returns the next batch parsed in one statement', async () => {
    const shard = 0;
    const rows = await insertShardRows(shard, 4);
    await waitFinal(shard);

    const first = rows[0];
    const read = await advanceAndRead(
      relayOutbox,
      shard,
      0n,
      { txid: first.txid, id: first.id, seq: 1n },
      500
    );
    expect(read).not.toBe(false);
    if (read === false || read.status !== 'rows') {
      throw new Error('expected advanceAndRead to return the next rows');
    }
    expect(read.watermarkSeq).toBe(1n);
    expect(
      read.rows.map(row => ({ txid: row.txid, id: row.id, eventId: eventOf(row).id }))
    ).toEqual(
      rows.slice(1).map(row => ({
        txid: row.txid,
        id: row.id,
        eventId: row.event.id,
      }))
    );
    // The batch is oldest-first, so its last row is the watermark maximum the relay reports.
    for (let index = 1; index < read.rows.length; index += 1) {
      const previous = read.rows[index - 1];
      const current = read.rows[index];
      expect(
        previous.txid < current.txid || (previous.txid === current.txid && previous.id < current.id)
      ).toBe(true);
    }
    expect(await watermarkSeq(shard)).toBe(1n);

    const last = rows[3];
    const empty = await advanceAndRead(
      relayOutbox,
      shard,
      1n,
      { txid: last.txid, id: last.id, seq: 4n },
      500
    );
    expect(empty).toEqual({ status: 'empty', waitingBehindHorizon: false });
    expect(await watermarkSeq(shard)).toBe(4n);
  }, 35_000);

  it('ends the advance-and-read statement with the oldest-first batch order', async () => {
    const statements: string[] = [];
    const query = islandApp.query.bind(islandApp);
    const spy = vi.spyOn(islandApp, 'query').mockImplementation(((
      config: unknown,
      ...args: unknown[]
    ) => {
      if (typeof config === 'string') statements.push(config);
      else if (config !== null && typeof config === 'object' && 'text' in config) {
        const { text } = config as { text?: unknown };
        if (typeof text === 'string') statements.push(text);
      }
      return (query as (...parameters: unknown[]) => unknown)(config, ...args);
    }) as typeof islandApp.query);
    try {
      const shard = 7;
      const rows = await insertShardRows(shard, 1);
      await waitFinal(shard);
      await advanceAndRead(
        relayOutbox,
        shard,
        0n,
        { txid: rows[0].txid, id: rows[0].id, seq: 1n },
        500
      );
    } finally {
      spy.mockRestore();
    }
    const statement = statements.find(text => text.includes('LEFT JOIN batch'));
    if (statement === undefined) throw new Error('advanceAndRead ran no batch statement');
    expect(statement).toMatch(/ORDER BY batch\.txid, batch\.id\s*$/);
  }, 35_000);

  it('returns a limited batch oldest-first with the watermark maximum last', async () => {
    const shard = 4;
    const rows = await insertShardRows(shard, 6);
    await waitFinal(shard);

    const read = await advanceAndRead(
      relayOutbox,
      shard,
      0n,
      { txid: rows[0].txid, id: rows[0].id, seq: 1n },
      2
    );
    expect(read).not.toBe(false);
    if (read === false || read.status !== 'rows') {
      throw new Error('expected advanceAndRead to return the next rows');
    }
    expect(read.rows.map(row => ({ txid: row.txid, id: row.id }))).toEqual(
      rows.slice(1, 3).map(row => ({ txid: row.txid, id: row.id }))
    );
    const last = read.rows.at(-1);
    const first = read.rows[0];
    if (first === undefined || last === undefined) throw new Error('expected two rows');
    expect(first.txid < last.txid || (first.txid === last.txid && first.id < last.id)).toBe(true);
  }, 35_000);

  it('reports a committed row waiting behind an open transaction', async () => {
    const shard = 1;
    const rows = await insertShardRows(shard, 1);
    await waitFinal(shard);

    const open = await island.connect('uts_app_a');
    await open.query('BEGIN');
    try {
      let held;
      do {
        held = await insertAudit(open, auditEvent());
      } while (held.shard !== shard);
      const later = await insertShardRows(shard, 1);

      const read = await advanceAndRead(
        relayOutbox,
        shard,
        0n,
        { txid: rows[0].txid, id: rows[0].id, seq: 1n },
        500
      );
      expect(read).toEqual({ status: 'empty', waitingBehindHorizon: true });
      expect(await watermarkSeq(shard)).toBe(1n);

      await open.query('ROLLBACK');
      await vi.waitFor(
        async () => {
          const next = await relayOutbox.read(shard, 500);
          expect(next.status === 'rows' ? next.rows.map(row => eventOf(row).id) : []).toEqual([
            later[0].event.id,
          ]);
        },
        { timeout: 30_000, interval: 200 }
      );
    } finally {
      await open.query('ROLLBACK').catch(() => undefined);
    }
  }, 35_000);

  it('returns false when the watermark moved before the move-and-read', async () => {
    const shard = 2;
    const rows = await insertShardRows(shard, 2);
    await waitFinal(shard);

    expect(
      await relayOutbox.advance(shard, 0n, {
        txid: rows[0].txid,
        id: rows[0].id,
        seq: 1n,
      })
    ).toBe(true);
    const stale = await advanceAndRead(
      relayOutbox,
      shard,
      0n,
      { txid: rows[1].txid, id: rows[1].id, seq: 2n },
      500
    );
    expect(stale).toBe(false);
    expect(await watermarkSeq(shard)).toBe(1n);
  }, 35_000);

  it('returns false for a runner queued behind a concurrent row lock', async () => {
    const shard = 3;
    const rows = await insertShardRows(shard, 2);
    await waitFinal(shard);
    const second = await island.connect('uts_app_b');
    const secondOutbox = identityStoreOutbox(new IdentityStore(second));
    const pids = await Promise.all(
      [islandApp, second].map(
        async client =>
          (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
      )
    );
    const blocked = (pid: number) =>
      vi.waitFor(
        async () => {
          const { rows: waiting } = await islandOwner.query<{ blocked: boolean }>(
            'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked',
            [pid]
          );
          expect(waiting[0].blocked).toBe(true);
        },
        { timeout: 600, interval: 5 }
      );

    const target = { txid: rows[0].txid, id: rows[0].id, seq: 1n };
    await islandOwner.query('BEGIN');
    const attempts: Promise<OutboxRead | false>[] = [];
    try {
      await islandOwner.query(
        'SELECT shard FROM uts.audit_relay_watermarks WHERE shard = $1 FOR UPDATE',
        [shard]
      );
      attempts.push(advanceAndRead(relayOutbox, shard, 0n, target, 500));
      await blocked(pids[0]);
      attempts.push(advanceAndRead(secondOutbox, shard, 0n, target, 500));
      await blocked(pids[1]);
    } finally {
      await islandOwner.query('ROLLBACK');
    }
    const [firstResult, secondResult] = await Promise.all(attempts);
    expect(firstResult).toMatchObject({
      status: 'rows',
      watermarkSeq: 1n,
      rows: [{ txid: rows[1].txid, id: rows[1].id }],
    });
    if (firstResult === false || firstResult.status !== 'rows') {
      throw new Error('expected advanceAndRead to return rows');
    }
    expect(firstResult.rows.map(row => eventOf(row).id)).toEqual([rows[1].event.id]);
    expect(secondResult).toBe(false);
    expect(await watermarkSeq(shard)).toBe(1n);
  }, 35_000);

  it('classifies missing shard, non-final and skipped targets as 22023', async () => {
    const shard = 5;
    const rows = await insertShardRows(shard, 2);
    await waitFinal(shard);

    expect(
      await advanceReadState(relayOutbox, 99, 0n, {
        txid: rows[0].txid,
        id: rows[0].id,
        seq: 1n,
      })
    ).toBe(INVALID_PARAMETER);
    expect(
      await advanceReadState(relayOutbox, shard, 0n, {
        txid: rows[1].txid,
        id: rows[1].id,
        seq: 1n,
      })
    ).toBe(INVALID_PARAMETER);

    const open = await island.connect('uts_app_a');
    await open.query('BEGIN');
    try {
      let held;
      do {
        held = await insertAudit(open, auditEvent());
      } while (held.shard !== shard);
      expect(
        await advanceReadState(relayOutbox, shard, 0n, {
          txid: held.txid,
          id: held.id,
          seq: 1n,
        })
      ).toBe(INVALID_PARAMETER);
    } finally {
      await open.query('ROLLBACK');
    }

    expect(await watermarkSeq(shard)).toBe(0n);
    const moved = await advanceAndRead(
      relayOutbox,
      shard,
      0n,
      { txid: rows[0].txid, id: rows[0].id, seq: 1n },
      500
    );
    expect(moved).toMatchObject({ status: 'rows', watermarkSeq: 1n });
  }, 35_000);

  it('bounds a blocked watermark row lock to 1s without leaking the session setting', async () => {
    const shard = 6;
    const rows = await insertShardRows(shard, 1);
    await waitFinal(shard);
    const lockTimeout = async () =>
      (await islandApp.query<{ lock: string }>("SELECT current_setting('lock_timeout') AS lock"))
        .rows[0].lock;
    const before = await lockTimeout();

    await islandOwner.query('BEGIN');
    try {
      await islandOwner.query(
        'SELECT shard FROM uts.audit_relay_watermarks WHERE shard = $1 FOR UPDATE',
        [shard]
      );
      await expect(
        advanceAndRead(relayOutbox, shard, 0n, { txid: rows[0].txid, id: rows[0].id, seq: 1n }, 500)
      ).rejects.toMatchObject({ failure: 'retryable', sqlState: '55P03' });
    } finally {
      await islandOwner.query('ROLLBACK');
    }

    expect(await lockTimeout()).toBe(before);
    const moved = await advanceAndRead(
      relayOutbox,
      shard,
      0n,
      { txid: rows[0].txid, id: rows[0].id, seq: 1n },
      500
    );
    expect(moved).toEqual({ status: 'empty', waitingBehindHorizon: false });
    expect(await watermarkSeq(shard)).toBe(1n);
  }, 35_000);
});
