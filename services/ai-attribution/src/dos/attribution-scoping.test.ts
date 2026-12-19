/**
 * Scoping tests for the attribution reads, the debug listing and the delete.
 *
 * The Durable Object stores its rows through the Durable Object SQLite driver,
 * which talks to `ctx.storage.sql`. The tests hand that storage a `node:sqlite`
 * database, so the class, the driver, the migration and every statement run
 * unchanged against a real engine; only the workerd binding is replaced. Two
 * different targets share one instance here, because the instance name joins the
 * labels, and each operation must still answer for its own target only.
 */
jest.mock('cloudflare:durable-objects', () => ({ retryable: jest.fn() }), { virtual: true });
jest.mock(
  'cloudflare:workers',
  () => ({
    DurableObject: class {
      protected ctx: unknown;
      protected env: unknown;
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }
    },
  }),
  { virtual: true }
);

/**
 * The generated `drizzle/migrations` module imports `.sql` and `.json` files,
 * which this jest setup does not transform, so the module is rebuilt here from
 * the same inputs: the real journal and every migration file it names.
 */
jest.mock('../../drizzle/migrations', () => {
  const fs = jest.requireActual('node:fs') as {
    readFileSync: (file: string, encoding: 'utf8') => string;
  };
  const path = jest.requireActual('node:path') as { join: (...parts: string[]) => string };
  const directory = path.join(__dirname, '../../drizzle');
  const journal = JSON.parse(
    fs.readFileSync(path.join(directory, 'meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; tag: string }[] };
  return {
    __esModule: true,
    default: {
      journal,
      migrations: Object.fromEntries(
        journal.entries.map(entry => [
          `m${String(entry.idx).padStart(4, '0')}`,
          fs.readFileSync(path.join(directory, `${entry.tag}.sql`), 'utf8'),
        ])
      ),
    },
  };
});

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  AttributionTrackerDO,
  attributionTrackerKey,
  type AttributionTarget,
} from './AttributionTracker.do';

type SqlRow = Record<string, unknown>;

function cursor(rows: SqlRow[], columns: string[]) {
  let position = 0;
  return {
    toArray: () => rows,
    raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column])) }),
    next: () => {
      const row = rows[position];
      position += 1;
      return row === undefined ? { value: undefined, done: true } : { value: row, done: false };
    },
  };
}

function sqlStorage(database: DatabaseSync, onQuery: (rowCount: number) => void) {
  return {
    sql: {
      exec: (query: string, ...params: SQLInputValue[]) => {
        // Cloudflare Durable Objects SQLite allows at most 100 bound parameters.
        if (params.length > 100) {
          throw new Error(`too many SQL variables: ${params.length}`);
        }
        const statement = database.prepare(query);
        const columns = statement.columns().map(column => column.name);
        if (columns.length === 0) {
          statement.run(...params);
          onQuery(0);
          return cursor([], []);
        }
        const rows = statement.all(...params) as SqlRow[];
        onQuery(rows.length);
        return cursor(rows, columns);
      },
    },
    transactionSync: <T>(run: () => T): T => {
      database.exec('BEGIN');
      try {
        const result = run();
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function openTracker(): {
  tracker: AttributionTrackerDO;
  ready: Promise<unknown>;
  database: DatabaseSync;
  queryCount: () => number;
  maxQueryRows: () => number;
  resetQueryStats: () => void;
} {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  let queries = 0;
  let maxRows = 0;
  let ready: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage: sqlStorage(database, rowCount => {
      queries += 1;
      maxRows = Math.max(maxRows, rowCount);
    }),
    blockConcurrencyWhile: (run: () => Promise<unknown>) => {
      ready = run();
      return ready;
    },
  };
  const tracker = new AttributionTrackerDO(
    ctx as unknown as ConstructorParameters<typeof AttributionTrackerDO>[0],
    {} as ConstructorParameters<typeof AttributionTrackerDO>[1]
  );
  return {
    tracker,
    ready,
    database,
    queryCount: () => queries,
    maxQueryRows: () => maxRows,
    resetQueryStats: () => {
      queries = 0;
      maxRows = 0;
    },
  };
}

/** Every stored row, read straight from the SQLite file the tracker writes. */
function tableSnapshot(database: DatabaseSync): Record<string, SqlRow[]> {
  return Object.fromEntries(
    ['attributions_metadata', 'lines_added', 'lines_removed'].map(table => {
      const rows = database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as SqlRow[];
      return [table, rows] as const;
    })
  );
}

const ORG = 'org-1';
// Two different targets, both naming the same instance.
const TARGET_A: AttributionTarget = {
  organization_id: ORG,
  project_id: 'P/src',
  file_path: 'a.ts',
};
const TARGET_B: AttributionTarget = {
  organization_id: ORG,
  project_id: 'P',
  file_path: 'src/a.ts',
};

const HASH_A = 'a'.repeat(40);
const HASH_A_FEATURE = 'b'.repeat(40);
const HASH_B = 'c'.repeat(40);

function track(
  tracker: AttributionTrackerDO,
  target: AttributionTarget,
  taskId: string,
  branch: string,
  lineHash: string
): number {
  const tracked = tracker.trackAttribution({
    ...target,
    user_id: `user-${taskId}`,
    branch,
    status: 'accepted',
    task_id: taskId,
    lines_added: [{ line_number: 3, line_hash: lineHash }],
    lines_removed: [],
  });
  return tracked.id;
}

/** One tracker holding rows for both targets, as a shared instance holds them. */
async function sharedInstance() {
  const { tracker, ready } = openTracker();
  await ready;
  const idOfA = track(tracker, TARGET_A, 'task-a', 'main', HASH_A);
  const idOfAOnFeature = track(tracker, TARGET_A, 'task-a-feature', 'feature', HASH_A_FEATURE);
  const idOfB = track(tracker, TARGET_B, 'task-b', 'main', HASH_B);
  return { tracker, idOfA, idOfAOnFeature, idOfB };
}

describe('attribution target scoping', () => {
  it('puts two different targets on one instance', () => {
    expect(attributionTrackerKey(TARGET_A)).toBe(attributionTrackerKey(TARGET_B));
  });

  it('returns only the events stored for the requested target', async () => {
    const { tracker } = await sharedInstance();

    const eventsA = tracker.getAttributionEvents(TARGET_A);
    const eventsB = tracker.getAttributionEvents(TARGET_B);

    expect(eventsA.events.map(event => event.taskId)).toEqual(['task-a', 'task-a-feature']);
    expect(eventsA.events.map(event => event.lineHashes)).toEqual([[HASH_A], [HASH_A_FEATURE]]);
    expect(eventsB.events.map(event => event.taskId)).toEqual(['task-b']);
    expect(eventsB.events.map(event => event.lineHashes)).toEqual([[HASH_B]]);
    expect(eventsA.has_more).toBe(false);
    expect(eventsA.next_cursor).toBeNull();
  });

  it('returns only the accepted line hashes stored for the requested target', async () => {
    const { tracker } = await sharedInstance();

    expect(tracker.getLinesAddedByHash(TARGET_A)).toEqual({
      lines_added: { [HASH_A]: [3], [HASH_A_FEATURE]: [3] },
      next_cursor: null,
      has_more: false,
    });
    expect(tracker.getLinesAddedByHash(TARGET_B)).toEqual({
      lines_added: { [HASH_B]: [3] },
      next_cursor: null,
      has_more: false,
    });
  });

  it('keeps the branch filter inside the requested target', async () => {
    const { tracker } = await sharedInstance();

    expect(
      tracker.getAttributionEvents(TARGET_A, 'main').events.map(event => event.taskId)
    ).toEqual(['task-a']);
    expect(
      tracker.getAttributionEvents(TARGET_A, 'feature').events.map(event => event.taskId)
    ).toEqual(['task-a-feature']);
  });

  it('lists and summarizes only the requested target, and keeps the instance totals apart', async () => {
    const { tracker } = await sharedInstance();

    const debugA = tracker.getDebugData(TARGET_A);
    const debugB = tracker.getDebugData(TARGET_B);

    expect(debugA.attributions.map(row => row.task_id)).toEqual(['task-a-feature', 'task-a']);
    expect(debugB.attributions.map(row => row.task_id)).toEqual(['task-b']);

    expect(debugA.summary).toEqual({
      total_attributions: 2,
      total_lines_added: 2,
      total_lines_removed: 0,
      by_status: { accepted: 2 },
      by_branch: { main: 1, feature: 1 },
    });
    expect(debugB.summary.total_attributions).toBe(1);
    expect(debugB.summary.by_branch).toEqual({ main: 1 });

    expect(debugA.instance_summary.total_attributions).toBe(3);
    expect(debugA.instance_summary.total_lines_added).toBe(3);
    expect(debugA.instance_summary.by_status).toEqual({ accepted: 3 });
    expect(debugB.instance_summary).toEqual(debugA.instance_summary);
  });

  it('refuses to delete a row through another target and leaves it in place', async () => {
    const { tracker, idOfA, idOfB } = await sharedInstance();

    expect(tracker.deleteAttribution(TARGET_B, idOfA)).toBe(false);
    expect(tracker.deleteAttribution(TARGET_A, idOfB)).toBe(false);

    expect(tracker.getAttributionEvents(TARGET_A).events.map(event => event.taskId)).toEqual([
      'task-a',
      'task-a-feature',
    ]);
    expect(tracker.getAttributionEvents(TARGET_B).events.map(event => event.taskId)).toEqual([
      'task-b',
    ]);
  });

  it('removes the row and its line records through its own target', async () => {
    const { tracker, idOfA } = await sharedInstance();

    expect(tracker.deleteAttribution(TARGET_A, idOfA)).toBe(true);

    expect(tracker.getAttributionEvents(TARGET_A).events.map(event => event.taskId)).toEqual([
      'task-a-feature',
    ]);
    expect(tracker.getLinesAddedByHash(TARGET_A).lines_added).toEqual({ [HASH_A_FEATURE]: [3] });
    expect(tracker.getAttributionEvents(TARGET_B).events.map(event => event.taskId)).toEqual([
      'task-b',
    ]);
  });

  it('does not return rows stored without an organization label', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    tracker.insertAttributionMetadata({
      user_id: 'user-legacy',
      project_id: TARGET_B.project_id,
      organization_id: null,
      branch: 'main',
      file_path: TARGET_B.file_path,
      status: 'accepted',
      task_id: 'task-unlabelled',
    });

    expect(tracker.getAttributionEvents(TARGET_B).events).toEqual([]);
    expect(tracker.deleteAttribution(TARGET_B, 1)).toBe(false);
  });

  it('keeps the query count bounded as attributions grow', async () => {
    const { tracker, ready, queryCount } = openTracker();
    await ready;
    for (let i = 0; i < 6; i += 1) {
      const target = i % 2 === 0 ? TARGET_A : TARGET_B;
      tracker.trackAttribution({
        ...target,
        user_id: `user-${i}`,
        branch: 'main',
        status: 'accepted',
        task_id: `task-${i}`,
        lines_added: [
          { line_number: 2, line_hash: `${i}`.repeat(40) },
          { line_number: 1, line_hash: `${i + 1}`.repeat(40) },
        ],
        lines_removed: [{ line_number: 4, line_hash: `${i + 2}`.repeat(40) }],
      });
    }
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-empty',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-empty',
      lines_added: [],
      lines_removed: [],
    });

    const beforeEvents = queryCount();
    const events = tracker.getAttributionEvents(TARGET_A).events;
    expect(queryCount() - beforeEvents).toBeLessThanOrEqual(1);
    expect(events.map(event => event.taskId)).toEqual(['task-0', 'task-2', 'task-4', 'task-empty']);
    expect(events.map(event => event.lineHashes)).toEqual([
      ['1111'.repeat(10), '0000'.repeat(10)],
      ['3333'.repeat(10), '2222'.repeat(10)],
      ['5555'.repeat(10), '4444'.repeat(10)],
      [],
    ]);

    const beforeDebug = queryCount();
    const debug = tracker.getDebugData(TARGET_A);
    expect(queryCount() - beforeDebug).toBeLessThanOrEqual(5);
    expect(debug.attributions.map(row => row.task_id)).toEqual([
      'task-empty',
      'task-4',
      'task-2',
      'task-0',
    ]);
    expect(debug.attributions.map(row => row.lines_added.map(line => line.line_number))).toEqual([
      [],
      [1, 2],
      [1, 2],
      [1, 2],
    ]);
    expect(debug.summary.total_attributions).toBe(4);
    expect(debug.summary.total_lines_added).toBe(6);
    expect(debug.summary.total_lines_removed).toBe(3);
    expect(debug.instance_summary.total_attributions).toBe(7);
    expect(debug.instance_summary.total_lines_added).toBe(12);
    expect(debug.instance_summary.total_lines_removed).toBe(6);
  });

  it('reads debug line rows for a target with more than 100 attributions', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    for (let i = 0; i < 105; i += 1) {
      const target = i < 101 ? TARGET_A : TARGET_B;
      tracker.trackAttribution({
        ...target,
        user_id: `user-${i}`,
        branch: 'main',
        status: 'accepted',
        task_id: `task-${i}`,
        lines_added: [{ line_number: 1, line_hash: `${i}`.padStart(40, '0') }],
        lines_removed: [{ line_number: 2, line_hash: `${i}`.padStart(40, '1') }],
      });
    }

    const debug = tracker.getDebugData(TARGET_A);

    expect(debug.attributions).toHaveLength(101);
    expect(debug.attributions.every(row => row.lines_added.length === 1)).toBe(true);
    expect(debug.attributions.every(row => row.lines_removed.length === 1)).toBe(true);
    expect(debug.summary.total_attributions).toBe(101);
    expect(debug.summary.total_lines_added).toBe(101);
    expect(debug.summary.total_lines_removed).toBe(101);
    expect(debug.instance_summary.total_attributions).toBe(105);
  });

  it('paginates events losslessly and bounds rows materialized per query', async () => {
    const { tracker, ready, resetQueryStats, maxQueryRows } = openTracker();
    await ready;
    for (let i = 0; i < 5; i += 1) {
      track(tracker, TARGET_A, `task-${i}`, 'main', `${i}`.repeat(40));
    }

    const seen: string[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < 10; page += 1) {
      resetQueryStats();
      const result = tracker.getAttributionEvents(TARGET_A, undefined, { limit: 2, cursor });
      expect(result.events.length).toBeLessThanOrEqual(2);
      expect(maxQueryRows()).toBeLessThanOrEqual(3);
      seen.push(...result.events.map(event => event.taskId ?? ''));
      if (!result.has_more) {
        expect(result.next_cursor).toBeNull();
        break;
      }
      expect(result.next_cursor).toBe(result.events.at(-1)?.id ?? null);
      cursor = result.next_cursor ?? undefined;
    }

    expect(seen).toEqual(['task-0', 'task-1', 'task-2', 'task-3', 'task-4']);
  });

  it('paginates line hashes losslessly with a bounded page', async () => {
    const { tracker, ready, resetQueryStats, maxQueryRows } = openTracker();
    await ready;
    const hashes: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const hash = `${i + 1}`.repeat(40);
      hashes.push(hash);
      track(tracker, TARGET_A, `task-${i}`, 'main', hash);
    }

    const seen: string[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < 10; page += 1) {
      resetQueryStats();
      const result = tracker.getLinesAddedByHash(TARGET_A, undefined, { limit: 2, cursor });
      expect(Object.keys(result.lines_added).length).toBeLessThanOrEqual(2);
      expect(maxQueryRows()).toBeLessThanOrEqual(3);
      seen.push(...Object.keys(result.lines_added));
      if (!result.has_more) {
        expect(result.next_cursor).toBeNull();
        break;
      }
      cursor = result.next_cursor ?? undefined;
    }

    expect(seen).toEqual(hashes);
  });

  it('filters debug rows by branch and paginates by attribution id', async () => {
    const { tracker, ready, resetQueryStats, queryCount, maxQueryRows } = openTracker();
    await ready;
    for (let i = 0; i < 5; i += 1) {
      track(tracker, TARGET_A, `task-${i}`, i % 2 === 0 ? 'main' : 'feature', `${i}`.repeat(40));
    }
    track(tracker, TARGET_B, 'task-b', 'main', HASH_B);

    resetQueryStats();
    const first = tracker.getDebugData(TARGET_A, 'main', { limit: 2 });
    expect(queryCount()).toBeLessThanOrEqual(5);
    expect(maxQueryRows()).toBeLessThanOrEqual(3);
    expect(first.attributions.map(row => row.task_id)).toEqual(['task-4', 'task-2']);
    expect(first.summary).toEqual({
      total_attributions: 3,
      total_lines_added: 3,
      total_lines_removed: 0,
      by_status: { accepted: 3 },
      by_branch: { main: 3 },
    });
    expect(first.instance_summary.total_attributions).toBe(6);
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).toBe(first.attributions.at(-1)?.id ?? null);

    const second = tracker.getDebugData(TARGET_A, 'main', {
      limit: 2,
      cursor: first.next_cursor ?? undefined,
    });
    expect(second.attributions.map(row => row.task_id)).toEqual(['task-0']);
    expect(second.has_more).toBe(false);
    expect(second.next_cursor).toBeNull();
    expect(second.summary.total_attributions).toBe(3);
  });

  it('stays within three queries on an empty debug page', async () => {
    const { tracker, ready, resetQueryStats, queryCount } = openTracker();
    await ready;
    track(tracker, TARGET_B, 'task-b', 'main', HASH_B);

    resetQueryStats();
    const debug = tracker.getDebugData(TARGET_A);
    expect(queryCount()).toBeLessThanOrEqual(3);
    expect(debug.attributions).toEqual([]);
    expect(debug.summary.total_attributions).toBe(0);
    expect(debug.instance_summary.total_attributions).toBe(1);
  });
});

describe('attribution native retries', () => {
  it('answers repeated reads identically and writes nothing to storage', async () => {
    const { tracker, ready, database } = openTracker();
    await ready;
    track(tracker, TARGET_A, 'task-a', 'main', HASH_A);
    track(tracker, TARGET_A, 'task-a-feature', 'feature', HASH_A_FEATURE);

    const before = tableSnapshot(database);
    const lines = tracker.getLinesAddedByHash(TARGET_A);
    const events = tracker.getAttributionEvents(TARGET_A);
    const debug = tracker.getDebugData(TARGET_A);

    expect(lines.lines_added).toEqual({ [HASH_A]: [3], [HASH_A_FEATURE]: [3] });
    expect(events.events.map(event => event.taskId)).toEqual(['task-a', 'task-a-feature']);
    expect(debug.attributions.map(row => row.task_id)).toEqual(['task-a-feature', 'task-a']);
    expect(tracker.getLinesAddedByHash(TARGET_A)).toEqual(lines);
    expect(tracker.getAttributionEvents(TARGET_A)).toEqual(events);
    expect(tracker.getDebugData(TARGET_A)).toEqual(debug);
    expect(tableSnapshot(database)).toEqual(before);
  });
});
