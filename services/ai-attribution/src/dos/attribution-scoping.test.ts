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
  it('batches line inserts within the SQLite parameter limit and preserves every row', async () => {
    const { tracker, ready, database, queryCount } = openTracker();
    await ready;

    const linesAdded = Array.from({ length: 100 }, (_, i) => ({
      line_number: i + 1,
      line_hash: `added-${String(i).padStart(40, '0')}`,
    }));
    const linesRemoved = Array.from({ length: 40 }, (_, i) => ({
      line_number: i + 1,
      line_hash: `removed-${String(i).padStart(40, '0')}`,
    }));

    const before = queryCount();
    const tracked = tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-bulk',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-bulk',
      lines_added: linesAdded,
      lines_removed: linesRemoved,
    });
    const queries = queryCount() - before;

    expect(tracked.id).toBe(1);
    expect(tracked.linesAdded).toBe(100);
    expect(tracked.linesRemoved).toBe(40);
    // One metadata insert plus 33-row chunks: 4 for added, 2 for removed.
    expect(queries).toBe(1 + Math.ceil(100 / 33) + Math.ceil(40 / 33));

    const storedAdded = database
      .prepare('SELECT line_number, line_hash FROM lines_added ORDER BY line_number')
      .all() as SqlRow[];
    const storedRemoved = database
      .prepare('SELECT line_number, line_hash FROM lines_removed ORDER BY line_number')
      .all() as SqlRow[];
    expect(storedAdded).toHaveLength(100);
    expect(storedRemoved).toHaveLength(40);
    expect(storedAdded[0]).toEqual({ line_number: 1, line_hash: linesAdded[0].line_hash });
    expect(storedAdded[99]).toEqual({ line_number: 100, line_hash: linesAdded[99].line_hash });
    expect(storedRemoved[39]).toEqual({
      line_number: 40,
      line_hash: linesRemoved[39].line_hash,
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
             AND branch GLOB ?
           ORDER BY created_at, id`
        )
        .all(ORG, TARGET_A.project_id, TARGET_A.file_path, '*') as { detail: string }[]
    )
      .map(row => row.detail)
      .join('\n');

    expect(plan).toContain('idx_target_status_created_id');
    expect(plan.toUpperCase()).not.toContain('TEMP B-TREE');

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

describe('attribution keyset pagination', () => {
  it('walks all attribution events across pages with the same result as the full read', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    track(tracker, TARGET_A, 'task-1', 'main', HASH_A);
    track(tracker, TARGET_A, 'task-2', 'feature', HASH_A_FEATURE);
    track(tracker, TARGET_B, 'task-other', 'main', HASH_B);
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-empty',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-empty',
      lines_added: [],
      lines_removed: [],
    });
    track(tracker, TARGET_A, 'task-3', 'main', HASH_A);

    const full = tracker.getAttributionEvents(TARGET_A, 'main');
    const paged: Array<{ id: number; taskId: string | null; lineHashes: string[] }> = [];
    let cursor: { created_at: string; id: number } | null = null;
    let pages = 0;
    do {
      const page = tracker.getAttributionEventsPage(TARGET_A, {
        branch: 'main',
        limit: 2,
        cursor,
      });
      expect(page.events.length).toBeLessThanOrEqual(2);
      paged.push(...page.events);
      cursor = page.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor !== null);

    expect(pages).toBe(2);
    expect(paged).toEqual(full);
    expect(paged.map(event => event.taskId)).toEqual(['task-1', 'task-empty', 'task-3']);
    expect(paged.map(event => event.lineHashes)).toEqual([[HASH_A], [], [HASH_A]]);
    const featurePage = tracker.getAttributionEventsPage(TARGET_A, {
      branch: 'feature',
      limit: 1,
    });
    expect(featurePage.events).toEqual([
      {
        id: full[0].id + 1,
        taskId: 'task-2',
        lineHashes: [HASH_A_FEATURE],
      },
    ]);
  });

  it('chunks the event line lookup so over 99 events stay within the parameter limit', async () => {
    const { tracker, ready, queryCount } = openTracker();
    await ready;
    for (let i = 0; i < 105; i += 1) {
      track(tracker, TARGET_A, `task-${i}`, 'main', `${i}`.padStart(40, '0'));
    }

    const before = queryCount();
    const page = tracker.getAttributionEventsPage(TARGET_A, { limit: 105 });

    expect(page.events).toHaveLength(105);
    expect(page.nextCursor).toBeNull();
    expect(page.events.every(event => event.lineHashes.length === 1)).toBe(true);
    // One metadata query plus two lines_added IN queries (99 and 6 ids).
    expect(queryCount() - before).toBe(3);
  });

  it('walks all line rows with deterministic keyset ordering and prototype-safe hashes', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-lines',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-lines',
      lines_added: [
        { line_number: 2, line_hash: 'constructor' },
        { line_number: 1, line_hash: 'constructor' },
        { line_number: 1, line_hash: '__proto__' },
        { line_number: 2, line_hash: HASH_A },
        { line_number: 1, line_hash: HASH_A },
      ],
      lines_removed: [],
    });
    track(tracker, TARGET_B, 'task-b', 'main', HASH_B);

    const collected: Array<{ id: number; line_hash: string; line_number: number }> = [];
    let cursor: { line_hash: string; line_number: number; id: number } | null = null;
    let pages = 0;
    do {
      const page = tracker.getLinesAddedByHashPage(TARGET_A, { limit: 2, cursor });
      expect(page.rows.length).toBeLessThanOrEqual(2);
      collected.push(...page.rows);
      cursor = page.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor !== null);

    expect(pages).toBe(3);
    const keys: Array<[string, number, number]> = collected.map(row => [
      row.line_hash,
      row.line_number,
      row.id,
    ]);
    expect(keys).toEqual(
      [...keys].sort((a, b) => {
        if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
        if (a[1] !== b[1]) return a[1] - b[1];
        return a[2] - b[2];
      })
    );
    expect(collected).toHaveLength(5);

    const grouped = Object.fromEntries(
      collected.map(row => [row.line_hash, [] as number[]] as const)
    ) as Record<string, number[]>;
    for (const row of collected) {
      grouped[row.line_hash].push(row.line_number);
    }
    const full = tracker.getLinesAddedByHash(TARGET_A);
    expect(Object.keys(grouped)).toEqual(Object.keys(full));
    expect(grouped).toEqual(full);
    expect(Object.hasOwn(grouped, '__proto__')).toBe(true);
    expect(grouped['__proto__']).toEqual([1]);
    expect(grouped.constructor).toEqual([1, 2]);
    expect(tracker.getLinesAddedByHashPage(TARGET_A, { branch: 'other', limit: 2 })).toEqual({
      rows: [],
      nextCursor: null,
    });
  });

  it('pages duplicate (line_hash, line_number) rows in id order', async () => {
    const { tracker, ready } = openTracker();
    await ready;
    const duplicateLines = Array.from({ length: 4 }, () => ({
      line_number: 3,
      line_hash: HASH_A,
    }));
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-dup-1',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-dup-1',
      lines_added: duplicateLines.slice(0, 2),
      lines_removed: [],
    });
    tracker.trackAttribution({
      ...TARGET_A,
      user_id: 'user-dup-2',
      branch: 'main',
      status: 'accepted',
      task_id: 'task-dup-2',
      lines_added: duplicateLines.slice(2),
      lines_removed: [],
    });

    const collected: Array<{ id: number; line_hash: string; line_number: number }> = [];
    let cursor: { line_hash: string; line_number: number; id: number } | null = null;
    let pages = 0;
    do {
      const page = tracker.getLinesAddedByHashPage(TARGET_A, { limit: 2, cursor });
      collected.push(...page.rows);
      cursor = page.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(10);
    } while (cursor !== null);

    expect(pages).toBe(2);
    expect(collected.map(row => row.id)).toEqual([1, 2, 3, 4]);
    expect(collected.every(row => row.line_hash === HASH_A && row.line_number === 3)).toBe(true);
  });

  it('rejects non-positive, non-safe, or overly large page limits', async () => {
    const { tracker, ready } = openTracker();
    await ready;

    for (const limit of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_VALUE,
      201,
    ]) {
      expect(() => tracker.getAttributionEventsPage(TARGET_A, { limit })).toThrow(RangeError);
      expect(() => tracker.getLinesAddedByHashPage(TARGET_A, { limit })).toThrow(RangeError);
    }
  });

  it('registers the paginated reads as retryable', () => {
    const { retryable } = jest.requireMock('cloudflare:durable-objects') as {
      retryable: jest.Mock;
    };
    const registered = retryable.mock.calls.flat();

    expect(registered).toContain(AttributionTrackerDO.prototype.getAttributionEventsPage);
    expect(registered).toContain(AttributionTrackerDO.prototype.getLinesAddedByHashPage);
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

    expect(lines).toEqual({ [HASH_A]: [3], [HASH_A_FEATURE]: [3] });
    expect(events.map(event => event.taskId)).toEqual(['task-a', 'task-a-feature']);
    expect(debug.attributions.map(row => row.task_id)).toEqual(['task-a-feature', 'task-a']);
    expect(tracker.getLinesAddedByHash(TARGET_A)).toEqual(lines);
    expect(tracker.getAttributionEvents(TARGET_A)).toEqual(events);
    expect(tracker.getDebugData(TARGET_A)).toEqual(debug);
    expect(tableSnapshot(database)).toEqual(before);
  });
});
