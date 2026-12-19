import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import migrations from './drizzle/migrations.js';
import { events } from './sqlite-schema.js';
import { readWorktreeChildSessions } from './worktree-child-sessions.js';

const sessionId = 'workspace_worktree_children';
const ownKiloSessionId = `ses_${'o'.repeat(26)}`;
const firstChild = `ses_${'a'.repeat(26)}`;
const secondChild = `ses_${'b'.repeat(26)}`;
const thirdChild = `ses_${'c'.repeat(26)}`;
const directory = '/workspace/worktrees/worktree_test';

function sessionPayload(input: {
  id: string;
  parentID: string;
  directory: string;
  type?: 'session.created' | 'session.updated';
}): string {
  const type = input.type ?? 'session.created';
  return JSON.stringify({
    type,
    event: type,
    properties: {
      info: { id: input.id, parentID: input.parentID, directory: input.directory },
    },
  });
}

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  statements.length = 0;
  return { db, sqlite, statements };
}

function row(input: {
  id?: number;
  entity_id: string | null;
  payload: string;
  timestamp?: number;
  stream_event_type?: string;
}) {
  return {
    ...(input.id === undefined ? {} : { id: input.id }),
    execution_id: '',
    session_id: sessionId,
    stream_event_type: input.stream_event_type ?? 'kilocode',
    payload: input.payload,
    timestamp: input.timestamp ?? 1,
    entity_id: input.entity_id,
  };
}

describe('readWorktreeChildSessions', () => {
  it('returns deduplicated child lineage ordered by event id and scoped to the worktree directory', async () => {
    const { db } = await fixture();
    await db.insert(events).values([
      row({
        id: 20,
        entity_id: `session/${secondChild}`,
        payload: sessionPayload({
          id: secondChild,
          parentID: ownKiloSessionId,
          directory,
          type: 'session.updated',
        }),
      }),
      row({
        id: 10,
        entity_id: `session/${firstChild}`,
        payload: sessionPayload({
          id: firstChild,
          parentID: ownKiloSessionId,
          directory,
        }),
      }),
      // A repeat lineage for the same child must not duplicate the result.
      row({
        id: 30,
        entity_id: `session/${firstChild}-repeat`,
        payload: sessionPayload({
          id: firstChild,
          parentID: ownKiloSessionId,
          directory,
        }),
      }),
      // A child in another directory is not part of this worktree.
      row({
        id: 40,
        entity_id: `session/${thirdChild}`,
        payload: sessionPayload({
          id: thirdChild,
          parentID: ownKiloSessionId,
          directory: '/workspace/other',
        }),
      }),
      // The session's own Kilo session is excluded.
      row({
        id: 50,
        entity_id: `session/${ownKiloSessionId}`,
        payload: sessionPayload({
          id: ownKiloSessionId,
          parentID: firstChild,
          directory,
        }),
      }),
      // Non-session events are not read.
      row({
        id: 60,
        entity_id: `message/${firstChild}`,
        payload: sessionPayload({
          id: secondChild,
          parentID: firstChild,
          directory,
        }),
      }),
    ]);

    expect(
      readWorktreeChildSessions({ db, sessionId, ownKiloSessionId, directory })
    ).toEqual([
      { sessionId: firstChild, parentSessionId: ownKiloSessionId },
      { sessionId: secondChild, parentSessionId: ownKiloSessionId },
    ]);
  });

  it('throws when stored rows disagree on the same child lineage', async () => {
    const { db } = await fixture();
    await db.insert(events).values([
      row({
        entity_id: `session/${firstChild}`,
        payload: sessionPayload({ id: firstChild, parentID: ownKiloSessionId, directory }),
      }),
      row({
        entity_id: `session/${firstChild}-conflict`,
        payload: sessionPayload({ id: firstChild, parentID: secondChild, directory }),
      }),
    ]);

    expect(() => readWorktreeChildSessions({ db, sessionId, ownKiloSessionId, directory })).toThrow(
      'worktree_child_lineage_conflict'
    );
  });

  it('uses the entity_id index range and isolates malformed non-session rows', async () => {
    const { db, sqlite, statements } = await fixture();
    await db.insert(events).values([
      row({ entity_id: 'message/malformed', payload: '{not json' }),
      row({ entity_id: null, payload: '{not json' }),
      // `session0` is the exclusive upper bound and must not be read.
      row({
        entity_id: 'session0',
        payload: sessionPayload({
          id: secondChild,
          parentID: ownKiloSessionId,
          directory,
        }),
      }),
      // A spoofed message row is outside the session prefix and must not be read.
      row({
        entity_id: `message/${firstChild}`,
        payload: sessionPayload({
          id: thirdChild,
          parentID: ownKiloSessionId,
          directory,
        }),
      }),
    ]);

    expect(readWorktreeChildSessions({ db, sessionId, ownKiloSessionId, directory })).toEqual([]);

    const statement = statements.at(-1);
    expect(statement).toBeDefined();
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${statement!.sql}`)
      .all(...statement!.params)
      .map(result => String((result as { detail: unknown }).detail));
    expect(
      plan.some(detail => detail.includes('SEARCH events USING INDEX events_entity_id_unique'))
    ).toBe(true);
    expect(plan.join('\n')).not.toContain('idx_events_type');
    expect(plan.join('\n')).not.toContain('SCAN events');
  });
});
