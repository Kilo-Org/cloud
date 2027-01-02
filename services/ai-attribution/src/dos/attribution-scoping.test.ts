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
import { MAX_TRACK_LINE_ENTRIES } from '../schemas';
import {
  AttributionTrackerDO,
  MAX_ATTRIBUTION_EVENT_PAGE_LINE_ROWS,
  MAX_ATTRIBUTION_EVENT_ROWS,
  MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION,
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

function sqlStorage(database: DatabaseSync, onQuery: () => void) {
  return {
    sql: {
      exec: (query: string, ...params: SQLInputValue[]) => {
        onQuery();
        // Cloudflare Durable Objects SQLite allows at most 100 bound parameters.
        if (params.length > 100) {
          throw new Error(`too many SQL variables: ${params.length}`);
        }
        const statement = database.prepare(query);
        const columns = statement.columns().map(column => column.name);
        if (columns.length === 0) {
          statement.run(...params);
          return cursor([], []);
        }
        return cursor(statement.all(...params) as SqlRow[], columns);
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
} {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  let queries = 0;
  let ready: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage: sqlStorage(database, () => {
      queries += 1;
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
  return { tracker, ready, database, queryCount: () => queries };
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

    expect(eventsA.map(event => event.taskId)).toEqual(['task-a', 'task-a-feature']);
    expect(eventsA.map(event => event.lineHashes)).toEqual([[HASH_A], [HASH_A_FEATURE]]);
    expect(eventsB.map(event => event.taskId)).toEqual(['task-b']);
    expect(eventsB.map(event => event.lineHashes)).toEqual([[HASH_B]]);
  });

  it('returns only the accepted line hashes stored for the requested target', async () => {
    const { tracker } = await sharedInstance();

    expect(tracker.getLinesAddedByHash(TARGET_A)).toEqual({
      [HASH_A]: [3],
      [HASH_A_FEATURE]: [3],
    });
    expect(tracker.getLinesAddedByHash(TARGET_B)).toEqual({ [HASH_B]: [3] });
  });

  it('keeps the branch filter inside the requested target', async () => {
    const { tracker } = await sharedInstance();

    expect(tracker.getAttributionEvents(TARGET_A, 'main').map(event => event.taskId)).toEqual([
      'task-a',
    ]);
    expect(tracker.getAttributionEvents(TARGET_A, 'feature').map(event => event.taskId)).toEqual([
      'task-a-feature',
    ]);
  });

  it('matches branch names containing glob metacharacters literally', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    track(tracker, TARGET_A, 'task-glob', 'feature/*', HASH_A);
    track(tracker, TARGET_A, 'task-star', 'feature/one', HASH_A_FEATURE);
    track(tracker, TARGET_A, 'task-question', 'main?', HASH_B);
    track(tracker, TARGET_A, 'task-question-char', 'mainX', HASH_B);

    const lines = tracker.getLinesAddedByHash(TARGET_A, 'feature/*');
    expect(lines).toEqual({ [HASH_A]: [3] });

    const events = tracker.getAttributionEvents(TARGET_A, 'feature/*');
    expect(events.map(event => event.taskId)).toEqual(['task-glob']);

    const page = tracker.getAttributionEventsPage(TARGET_A, { branch: 'feature/*', limit: 10 });
    expect(page.events.map(event => event.taskId)).toEqual(['task-glob']);

    const questionLines = tracker.getLinesAddedByHash(TARGET_A, 'main?');
    expect(questionLines).toEqual({ [HASH_B]: [3] });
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

    expect(tracker.getAttributionEvents(TARGET_A).map(event => event.taskId)).toEqual([
      'task-a',
      'task-a-feature',
    ]);
    expect(tracker.getAttributionEvents(TARGET_B).map(event => event.taskId)).toEqual(['task-b']);
  });

  it('removes the row and its line records through its own target', async () => {
    const { tracker, idOfA } = await sharedInstance();

    expect(tracker.deleteAttribution(TARGET_A, idOfA)).toBe(true);

    expect(tracker.getAttributionEvents(TARGET_A).map(event => event.taskId)).toEqual([
      'task-a-feature',
    ]);
    expect(tracker.getLinesAddedByHash(TARGET_A)).toEqual({ [HASH_A_FEATURE]: [3] });
    expect(tracker.getAttributionEvents(TARGET_B).map(event => event.taskId)).toEqual(['task-b']);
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

    expect(tracker.getAttributionEvents(TARGET_B)).toEqual([]);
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
    const events = tracker.getAttributionEvents(TARGET_A);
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
    expect(queryCount() - beforeDebug).toBeLessThanOrEqual(9);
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

    const debug = tracker.getDebugData(TARGET_A, { limit: 200 });

    expect(debug.attributions).toHaveLength(101);
    expect(debug.nextCursor).toBeNull();
    expect(debug.attributions.every(row => row.lines_added.length === 1)).toBe(true);
    expect(debug.attributions.every(row => row.lines_removed.length === 1)).toBe(true);
    expect(debug.summary.total_attributions).toBe(101);
    expect(debug.summary.total_lines_added).toBe(101);
    expect(debug.summary.total_lines_removed).toBe(101);
    expect(debug.instance_summary.total_attributions).toBe(105);
  });

  it('keeps the unfiltered debug listing unless pagination is requested and walks keyset pages deterministically', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    for (let i = 0; i < 55; i += 1) {
      tracker.trackAttribution({
        ...TARGET_A,
        user_id: `user-${i}`,
        branch: i % 2 === 0 ? 'main' : 'feature',
        status: 'accepted',
        task_id: `task-${i}`,
        lines_added: [{ line_number: 1, line_hash: `${i}`.padStart(40, '0') }],
        lines_removed: [],
      });
    }
    tracker.trackAttribution({
      ...TARGET_B,
      user_id: 'user-other',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-other',
      lines_added: [{ line_number: 1, line_hash: HASH_B }],
      lines_removed: [],
    });

    const legacy = tracker.getDebugData(TARGET_A);
    expect(legacy.attributions).toHaveLength(55);
    expect(legacy.nextCursor).toBeNull();

    const firstPage = tracker.getDebugData(TARGET_A, { limit: 50 });
    expect(firstPage.attributions).toHaveLength(50);
    expect(firstPage.attributions.map(row => row.task_id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `task-${54 - index}`)
    );
    expect(firstPage.nextCursor).not.toBeNull();
    expect(firstPage.summary.total_attributions).toBe(55);
    expect(firstPage.summary.total_lines_added).toBe(55);
    expect(firstPage.instance_summary.total_attributions).toBe(56);

    const secondPage = tracker.getDebugData(TARGET_A, { limit: 50, cursor: firstPage.nextCursor });
    expect(secondPage.attributions).toHaveLength(5);
    expect(secondPage.attributions.map(row => row.task_id)).toEqual([
      'task-4',
      'task-3',
      'task-2',
      'task-1',
      'task-0',
    ]);
    expect(secondPage.nextCursor).toBeNull();
    const allIds = [...firstPage.attributions, ...secondPage.attributions].map(row => row.id);
    expect(new Set(allIds).size).toBe(55);
    expect(allIds).toEqual([...allIds].sort((a, b) => b - a));
  });

  it('bounds line records on paginated debug pages and reports stored line counts', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    const addedLines = Array.from(
      { length: MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION + 250 },
      (_, i) => ({
        line_number: i + 1,
        line_hash: `${i}`.padStart(40, '0'),
      })
    );
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-bulk-lines',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-bulk-lines',
      lines_added: addedLines,
      lines_removed: [{ line_number: 1, line_hash: HASH_A }],
    });
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-newer-lines',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-newer-lines',
      lines_added: [{ line_number: 1, line_hash: HASH_A_FEATURE }],
      lines_removed: [],
    });

    const legacy = tracker.getDebugData(TARGET_A);
    const legacyBulk = legacy.attributions.find(row => row.task_id === 'task-bulk-lines');
    expect(legacyBulk?.lines_added).toHaveLength(addedLines.length);
    expect(legacyBulk?.lines_added_count).toBeUndefined();

    const page = tracker.getDebugData(TARGET_A, { limit: 50 });
    expect(page.attributions).toHaveLength(2);
    const bulk = page.attributions.find(row => row.task_id === 'task-bulk-lines');
    expect(bulk?.lines_added).toHaveLength(MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION - 1);
    expect(bulk?.lines_added_count).toBe(addedLines.length);
    expect(bulk?.lines_removed).toHaveLength(1);
    expect(bulk?.lines_removed_count).toBe(1);

    const newer = page.attributions.find(row => row.task_id === 'task-newer-lines');
    expect(newer?.lines_added).toHaveLength(1);
    expect(newer?.lines_added_count).toBe(1);
  });

  it('validates debug page limits and isolates branch filtering to the target', async () => {
    const { tracker } = await sharedInstance();

    for (const limit of [0, -1, 1.5, 201]) {
      expect(() => tracker.getDebugData(TARGET_A, { limit })).toThrow(RangeError);
    }

    const feature = tracker.getDebugData(TARGET_A, { branch: 'feature' });
    expect(feature.attributions.map(row => row.task_id)).toEqual(['task-a-feature']);
    expect(feature.summary).toEqual({
      total_attributions: 1,
      total_lines_added: 1,
      total_lines_removed: 0,
      by_status: { accepted: 1 },
      by_branch: { feature: 1 },
    });
    expect(feature.instance_summary.total_attributions).toBe(3);
    expect(feature.instance_summary.by_branch).toEqual({ main: 2, feature: 1 });
  });
});

describe('attribution write batching and indexes', () => {
  const hexHash = (seed: number) => seed.toString(16).padStart(40, '0');
  const line = (line_number: number, seed: number, emptyHash = false) => ({
    line_number,
    line_hash: emptyHash ? '' : hexHash(seed),
  });

  const bothDirectionCases = [
    {
      name: 'stores small inputs for both directions',
      added: [line(0, 1), line(3, 2), line(3, 2)],
      removed: [line(0, 3, true), line(7, 4)],
    },
    {
      name: 'stores both directions at the chunk boundary',
      added: Array.from({ length: 33 }, (_, i) => line(i, i + 10)),
      removed: Array.from({ length: 34 }, (_, i) => line(i + 1, i + 100, i % 3 === 0)),
    },
    {
      name: 'stores both directions at the supported per-direction cap',
      added: Array.from({ length: MAX_TRACK_LINE_ENTRIES }, (_, i) =>
        line(i === 0 ? 0 : i % 100, i % 17 === 0 ? 1 : i + 1000)
      ),
      removed: Array.from({ length: MAX_TRACK_LINE_ENTRIES }, (_, i) =>
        line(i % 50, i + 5000, i % 2 === 0)
      ),
    },
  ];

  const singleDirectionCases = [
    {
      name: 'stores no line rows for empty directions',
      added: [],
      removed: [],
      expectedQueries: 1,
    },
    {
      name: 'stores added lines with zero line numbers and duplicates',
      added: [line(0, 1), line(0, 1), line(2, 2)],
      removed: [],
      expectedQueries: 2,
    },
    {
      name: 'stores removed lines including empty placeholder hashes',
      added: [],
      removed: [line(0, 3, true), line(4, 3, true), line(4, 4)],
      expectedQueries: 2,
    },
  ];

  it.each([
    ...singleDirectionCases,
    ...bothDirectionCases.map(item => ({ ...item, expectedQueries: 3 })),
  ])('$name and preserves every persisted line', async ({ added, removed, expectedQueries }) => {
    const { tracker, ready, database, queryCount } = openTracker();
    await ready;

    const before = queryCount();
    const tracked = tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-bulk',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-bulk',
      lines_added: added,
      lines_removed: removed,
    });
    const queries = queryCount() - before;

    expect(tracked).toMatchObject({
      id: 1,
      user_id: 'user-bulk',
      organization_id: TARGET_A.organization_id,
      project_id: TARGET_A.project_id,
      branch: 'main',
      file_path: TARGET_A.file_path,
      status: 'accepted',
      task_id: 'task-bulk',
      linesAdded: added.length,
      linesRemoved: removed.length,
    });
    expect(queries).toBe(expectedQueries);

    const snapshot = tableSnapshot(database);
    expect(snapshot.attributions_metadata).toHaveLength(1);
    expect(snapshot.attributions_metadata[0]).toMatchObject({
      id: tracked.id,
      user_id: 'user-bulk',
      organization_id: TARGET_A.organization_id,
      project_id: TARGET_A.project_id,
      branch: 'main',
      file_path: TARGET_A.file_path,
      status: 'accepted',
      task_id: 'task-bulk',
    });
    expect(typeof snapshot.attributions_metadata[0].created_at).toBe('string');
    expect(snapshot.lines_added).toEqual(
      added.map((entry, index) => ({
        id: index + 1,
        attributions_metadata_id: tracked.id,
        line_number: entry.line_number,
        line_hash: entry.line_hash,
      }))
    );
    expect(snapshot.lines_removed).toEqual(
      removed.map((entry, index) => ({
        id: index + 1,
        attributions_metadata_id: tracked.id,
        line_number: entry.line_number,
        line_hash: entry.line_hash,
      }))
    );
  });

  it('uses the same write-statement count for both directions regardless of line count', async () => {
    const counts: number[] = [];
    for (const lines of [1, 33, 34, 100, MAX_TRACK_LINE_ENTRIES]) {
      const { tracker, ready, queryCount } = openTracker();
      await ready;
      const before = queryCount();
      tracker.trackAttribution({
        ...TARGET_A,
        user_id: 'user-constant',
        branch: 'main',
        status: 'accepted',
        task_id: 'task-constant',
        lines_added: Array.from({ length: lines }, (_, i) => line(i, i + 1)),
        lines_removed: Array.from({ length: lines }, (_, i) => line(i, i + 1, true)),
      });
      counts.push(queryCount() - before);
    }
    expect(counts).toEqual([3, 3, 3, 3, 3]);
  });

  it('rolls back metadata and both line tables when the second direction insert fails', async () => {
    const { tracker, ready, database, queryCount } = openTracker();
    await ready;
    database.exec(`
      CREATE TRIGGER reject_removed BEFORE INSERT ON lines_removed
      BEGIN
        SELECT RAISE(ABORT, 'removed insert failed');
      END;
    `);

    const before = queryCount();
    expect(() =>
      tracker.trackAttribution({
        ...TARGET_A,
        user_id: 'user-rollback',
        branch: 'main',
        status: 'accepted',
        task_id: 'task-rollback',
        lines_added: [line(1, 1), line(2, 2)],
        lines_removed: [line(3, 3, true)],
      })
    ).toThrow(/removed insert failed/);

    expect(queryCount() - before).toBe(3);
    expect(tableSnapshot(database)).toEqual({
      attributions_metadata: [],
      lines_added: [],
      lines_removed: [],
    });
  });

  it('adds the composite target index without removing existing indexes', async () => {
    const { ready, database } = openTracker();
    await ready;

    const indexNames = (
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attributions_metadata'"
        )
        .all() as { name: string }[]
    ).map(row => row.name);

    expect(indexNames).toEqual(
      expect.arrayContaining([
        'idx_file_path',
        'idx_created_at',
        'idx_user_org',
        'idx_target_status_created_id',
        'idx_target_status_branch_created_id',
        'idx_target_created_id',
      ])
    );

    const plan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, task_id
           FROM attributions_metadata
           WHERE status = 'accepted'
             AND organization_id = ?
             AND project_id = ?
             AND file_path = ?
           ORDER BY created_at, id`
        )
        .all(ORG, TARGET_A.project_id, TARGET_A.file_path) as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(plan).toContain('idx_target_status_created_id');
    expect(plan).not.toContain('idx_target_status_branch_created_id');
    expect(plan.toUpperCase()).not.toContain('TEMP B-TREE');

    const branchedPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, task_id
           FROM attributions_metadata
           WHERE status = 'accepted'
             AND organization_id = ?
             AND project_id = ?
             AND file_path = ?
             AND branch = ?
           ORDER BY created_at, id`
        )
        .all(ORG, TARGET_A.project_id, TARGET_A.file_path, 'main') as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(branchedPlan).toContain('idx_target_status_branch_created_id');
    expect(branchedPlan.toUpperCase()).not.toContain('TEMP B-TREE');

    const debugPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT *
           FROM attributions_metadata
           WHERE organization_id = ?
             AND project_id = ?
             AND file_path = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(ORG, TARGET_A.project_id, TARGET_A.file_path, 51) as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(debugPlan).toContain('idx_target_created_id');
    expect(debugPlan.toUpperCase()).not.toContain('TEMP B-TREE');
  });

  it('adds the lines_added attribution line-number index and avoids sorting joined lines', async () => {
    const { ready, database } = openTracker();
    await ready;

    const lineIndexNames = (
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'lines_added'")
        .all() as { name: string }[]
    ).map(row => row.name);

    expect(lineIndexNames).toEqual(
      expect.arrayContaining(['idx_hash_added', 'idx_attribution_added_line_number'])
    );
    expect(lineIndexNames).not.toContain('idx_attribution_added');

    const eventsPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT attributions_metadata.id, attributions_metadata.task_id, lines_added.line_hash
           FROM attributions_metadata
           LEFT JOIN lines_added
             ON lines_added.attributions_metadata_id = attributions_metadata.id
           WHERE attributions_metadata.status = 'accepted'
             AND attributions_metadata.organization_id = ?
             AND attributions_metadata.project_id = ?
             AND attributions_metadata.file_path = ?
             AND attributions_metadata.branch = ?
           ORDER BY attributions_metadata.created_at DESC,
                    attributions_metadata.id DESC,
                    lines_added.line_number
           LIMIT ?`
        )
        .all(
          ORG,
          TARGET_A.project_id,
          TARGET_A.file_path,
          'main',
          MAX_ATTRIBUTION_EVENT_ROWS + 1
        ) as {
        detail: string;
      }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(eventsPlan).toContain('idx_target_status_branch_created_id');
    expect(eventsPlan).toContain('idx_attribution_added_line_number');
    expect(eventsPlan.toUpperCase()).not.toContain('TEMP B-TREE');

    const unbranchedEventsPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT attributions_metadata.id, attributions_metadata.task_id, lines_added.line_hash
           FROM attributions_metadata
           LEFT JOIN lines_added
             ON lines_added.attributions_metadata_id = attributions_metadata.id
           WHERE attributions_metadata.status = 'accepted'
             AND attributions_metadata.organization_id = ?
             AND attributions_metadata.project_id = ?
             AND attributions_metadata.file_path = ?
           ORDER BY attributions_metadata.created_at DESC,
                    attributions_metadata.id DESC,
                    lines_added.line_number
           LIMIT ?`
        )
        .all(ORG, TARGET_A.project_id, TARGET_A.file_path, MAX_ATTRIBUTION_EVENT_ROWS + 1) as {
        detail: string;
      }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(unbranchedEventsPlan).toContain('idx_target_status_created_id');
    expect(unbranchedEventsPlan).not.toContain('idx_target_status_branch_created_id');
    expect(unbranchedEventsPlan.toUpperCase()).not.toContain('TEMP B-TREE');

    const linesAddedPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT lines_added.line_hash, lines_added.line_number
           FROM lines_added
           INNER JOIN attributions_metadata
             ON lines_added.attributions_metadata_id = attributions_metadata.id
           WHERE attributions_metadata.status = 'accepted'
             AND attributions_metadata.organization_id = ?
             AND attributions_metadata.project_id = ?
             AND attributions_metadata.file_path = ?
             AND attributions_metadata.branch = ?
           ORDER BY lines_added.line_hash, lines_added.line_number`
        )
        .all(ORG, TARGET_A.project_id, TARGET_A.file_path, 'main') as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(linesAddedPlan).toContain('idx_target_status_branch_created_id');

    const unbranchedLinesAddedPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT lines_added.line_hash, lines_added.line_number
           FROM lines_added
           INNER JOIN attributions_metadata
             ON lines_added.attributions_metadata_id = attributions_metadata.id
           WHERE attributions_metadata.status = 'accepted'
             AND attributions_metadata.organization_id = ?
             AND attributions_metadata.project_id = ?
             AND attributions_metadata.file_path = ?
           ORDER BY lines_added.line_hash, lines_added.line_number`
        )
        .all(ORG, TARGET_A.project_id, TARGET_A.file_path) as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(unbranchedLinesAddedPlan).toContain('idx_target_status_created_id');
    expect(unbranchedLinesAddedPlan).not.toContain('idx_target_status_branch_created_id');

    const debugLinesPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, attributions_metadata_id, line_number, line_hash
           FROM lines_added
           WHERE attributions_metadata_id IN (?, ?)
           ORDER BY attributions_metadata_id, line_number`
        )
        .all(1, 2) as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(debugLinesPlan).toContain('idx_attribution_added_line_number');
    expect(debugLinesPlan.toUpperCase()).not.toContain('TEMP B-TREE');
  });
});

describe('attribution event pagination', () => {
  it('walks keyset pages deterministically in chronological order without repeating events', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    for (let i = 0; i < 55; i += 1) {
      track(tracker, TARGET_A, `task-${i}`, 'main', `${i}`.padStart(40, '0'));
    }

    const firstPage = tracker.getAttributionEventsPage(TARGET_A, { limit: 50 });
    expect(firstPage.events).toHaveLength(50);
    expect(firstPage.events.map(event => event.taskId)).toEqual(
      Array.from({ length: 50 }, (_, index) => `task-${index + 5}`)
    );
    expect(firstPage.nextCursor?.created_at).toEqual(expect.any(String));
    expect(firstPage.nextCursor?.id).toBe(firstPage.events[0].id);

    const secondPage = tracker.getAttributionEventsPage(TARGET_A, {
      limit: 50,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.events).toHaveLength(5);
    expect(secondPage.events.map(event => event.taskId)).toEqual([
      'task-0',
      'task-1',
      'task-2',
      'task-3',
      'task-4',
    ]);
    expect(secondPage.nextCursor).toBeNull();

    const allIds = [...firstPage.events, ...secondPage.events].map(event => event.id);
    expect(new Set(allIds).size).toBe(55);
    expect(allIds).toEqual(expect.arrayContaining([1, 55]));
    expect(Math.min(...allIds)).toBe(1);
    expect(Math.max(...allIds)).toBe(55);

    const defaultPage = tracker.getAttributionEventsPage(TARGET_A);
    expect(defaultPage.events).toHaveLength(50);
    expect(defaultPage.nextCursor?.id).toBe(defaultPage.events[0].id);
  });

  it('scopes pages to the target and branch and orders line hashes by line number', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-main',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-main',
      lines_added: [
        { line_number: 3, line_hash: HASH_B },
        { line_number: 1, line_hash: HASH_A },
        { line_number: 2, line_hash: HASH_A_FEATURE },
      ],
      lines_removed: [],
    });
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-empty',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-empty',
      lines_added: [],
      lines_removed: [],
    });
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-feature',
      branch: 'feature',
      status: 'accepted',
      task_id: 'task-feature',
      lines_added: [{ line_number: 1, line_hash: HASH_A_FEATURE }],
      lines_removed: [],
    });
    tracker.trackAttribution({
      ...TARGET_B,
      user_id: 'user-b',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-b',
      lines_added: [{ line_number: 1, line_hash: HASH_B }],
      lines_removed: [],
    });

    const mainPage = tracker.getAttributionEventsPage(TARGET_A, { branch: 'main', limit: 10 });
    expect(mainPage.events.map(event => event.taskId)).toEqual(['task-main', 'task-empty']);
    expect(mainPage.events.map(event => event.lineHashes)).toEqual([
      [HASH_A, HASH_A_FEATURE, HASH_B],
      [],
    ]);
    expect(mainPage.nextCursor).toBeNull();

    const allTargetA = tracker.getAttributionEventsPage(TARGET_A, { limit: 10 });
    expect(allTargetA.events.map(event => event.taskId)).toEqual([
      'task-main',
      'task-empty',
      'task-feature',
    ]);

    const targetBPage = tracker.getAttributionEventsPage(TARGET_B, { limit: 10 });
    expect(targetBPage.events.map(event => event.taskId)).toEqual(['task-b']);
  });

  it('keeps the page query count bounded and chunks line lookups below the parameter limit', async () => {
    const { tracker, ready, queryCount } = openTracker();
    await ready;
    for (let i = 0; i < 120; i += 1) {
      tracker.trackAttribution({
        ...TARGET_A,
        user_id: `user-${i}`,
        branch: 'main',
        status: 'accepted',
        task_id: `task-${i}`,
        lines_added: [{ line_number: 1, line_hash: `${i}`.padStart(40, '0') }],
        lines_removed: [],
      });
    }

    const beforeSmall = queryCount();
    const smallPage = tracker.getAttributionEventsPage(TARGET_A, { limit: 10 });
    expect(queryCount() - beforeSmall).toBe(2);
    expect(smallPage.events).toHaveLength(10);

    const beforeLarge = queryCount();
    const largePage = tracker.getAttributionEventsPage(TARGET_A, { limit: 120 });
    expect(queryCount() - beforeLarge).toBe(3);
    expect(largePage.events).toHaveLength(120);
    expect(largePage.events.every(event => event.lineHashes.length === 1)).toBe(true);
    expect(largePage.nextCursor).toBeNull();
  });

  it('bounds line rows on paginated event pages and reports stored per-event counts', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    const lineCount = MAX_ATTRIBUTION_EVENT_PAGE_LINE_ROWS + 250;
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-bulk-lines',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-bulk-lines',
      lines_added: Array.from({ length: lineCount }, (_, i) => ({
        line_number: i + 1,
        line_hash: `${i}`.padStart(40, '0'),
      })),
      lines_removed: [],
    });
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-newer-lines',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-newer-lines',
      lines_added: [{ line_number: 1, line_hash: HASH_A_FEATURE }],
      lines_removed: [],
    });

    const page = tracker.getAttributionEventsPage(TARGET_A, { limit: 50 });
    expect(page.events.map(event => event.taskId)).toEqual(['task-bulk-lines', 'task-newer-lines']);
    const bulk = page.events.find(event => event.taskId === 'task-bulk-lines');
    const newer = page.events.find(event => event.taskId === 'task-newer-lines');
    expect(newer?.lineHashes).toEqual([HASH_A_FEATURE]);
    expect(newer?.lineHashCount).toBe(1);
    expect(bulk?.lineHashes).toHaveLength(MAX_ATTRIBUTION_EVENT_PAGE_LINE_ROWS - 1);
    expect(bulk?.lineHashCount).toBe(lineCount);
    expect(
      page.events.reduce((total, event) => total + event.lineHashes.length, 0)
    ).toBeLessThanOrEqual(MAX_ATTRIBUTION_EVENT_PAGE_LINE_ROWS);
  });

  it('validates page limits and uses the status composite index without a temp b-tree', async () => {
    const { tracker, ready, database } = openTracker();
    await ready;

    for (const limit of [0, -1, 1.5, 201]) {
      expect(() => tracker.getAttributionEventsPage(TARGET_A, { limit })).toThrow(RangeError);
    }

    const plan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, task_id, created_at
           FROM attributions_metadata
           WHERE status = 'accepted'
             AND organization_id = ?
             AND project_id = ?
             AND file_path = ?
             AND branch = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(
          ORG,
          TARGET_A.project_id,
          TARGET_A.file_path,
          'main',
          '2026-10-30 10:00:00',
          '2026-10-30 10:00:00',
          100,
          51
        ) as {
        detail: string;
      }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(plan).toContain('idx_target_status_branch_created_id');
    expect(plan.toUpperCase()).not.toContain('TEMP B-TREE');

    const unbranchedPlan = (
      database
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, task_id, created_at
           FROM attributions_metadata
           WHERE status = 'accepted'
             AND organization_id = ?
             AND project_id = ?
             AND file_path = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(
          ORG,
          TARGET_A.project_id,
          TARGET_A.file_path,
          '2026-10-30 10:00:00',
          '2026-10-30 10:00:00',
          100,
          51
        ) as {
        detail: string;
      }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(unbranchedPlan).toContain('idx_target_status_created_id');
    expect(unbranchedPlan).not.toContain('idx_target_status_branch_created_id');
    expect(unbranchedPlan.toUpperCase()).not.toContain('TEMP B-TREE');
  });
});

describe('attribution event read bound', () => {
  it('serves only the newest complete events once a target exceeds the row bound', async () => {
    const { tracker, ready, database } = openTracker();
    await ready;
    const oldest = track(tracker, TARGET_A, 'task-oldest', 'main', HASH_A);
    track(tracker, TARGET_A, 'task-newest', 'main', HASH_B);
    database
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO lines_added (attributions_metadata_id, line_number, line_hash)
         SELECT ?, i + 3, ? FROM n`
      )
      .run(MAX_ATTRIBUTION_EVENT_ROWS - 2, oldest, HASH_A);

    // Exactly at the bound nothing is dropped.
    const full = tracker.getAttributionEvents(TARGET_A);
    expect(full.map(event => event.taskId)).toEqual(['task-oldest', 'task-newest']);
    expect(full[0].lineHashes).toHaveLength(MAX_ATTRIBUTION_EVENT_ROWS - 1);

    track(tracker, TARGET_A, 'task-latest', 'main', HASH_A_FEATURE);
    expect(tracker.getAttributionEvents(TARGET_A).map(event => event.taskId)).toEqual([
      'task-newest',
      'task-latest',
    ]);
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
    const page = tracker.getAttributionEventsPage(TARGET_A, { limit: 50 });
    const debug = tracker.getDebugData(TARGET_A);

    expect(lines).toEqual({ [HASH_A]: [3], [HASH_A_FEATURE]: [3] });
    expect(events.map(event => event.taskId)).toEqual(['task-a', 'task-a-feature']);
    expect(page.events.map(event => event.taskId)).toEqual(['task-a', 'task-a-feature']);
    expect(debug.attributions.map(row => row.task_id)).toEqual(['task-a-feature', 'task-a']);
    expect(tracker.getLinesAddedByHash(TARGET_A)).toEqual(lines);
    expect(tracker.getAttributionEvents(TARGET_A)).toEqual(events);
    expect(tracker.getAttributionEventsPage(TARGET_A, { limit: 50 })).toEqual(page);
    expect(tracker.getDebugData(TARGET_A)).toEqual(debug);
    expect(tableSnapshot(database)).toEqual(before);
  });
});
