/**
 * Tests for the attribution read paths that the admin routes serve. The Durable
 * Object runs on workerd in production, so the class is built here without its
 * SQLite-backed constructor and given a scripted query chain. The route tests
 * drive the real Hono app with that same class, so the JSON the admin consumer
 * parses is produced by the code under test.
 */
jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), { virtual: true });
jest.mock('cloudflare:durable-objects', () => ({ retryable: jest.fn() }), { virtual: true });
jest.mock('../drizzle/migrations', () => ({
  default: { journal: { entries: [] }, migrations: {} },
}));

let mockTracker: unknown;

jest.mock('./dos/AttributionTracker.do', () => {
  const actual = jest.requireActual('./dos/AttributionTracker.do');
  return {
    ...actual,
    getAttributionTrackerDO: () => mockTracker,
  };
});

import type { HonoContext } from './ai-attribution.worker';
import { AttributionTrackerDO } from './dos/AttributionTracker.do';
import type { AttributionsMetadataSelect } from './db/sqlite-schema';

const ADMIN_SECRET = 'test-admin-secret';
const TARGET = { organization_id: 'org-1', project_id: 'project-1', file_path: 'src/index.ts' };

type QueryResults = unknown[];

function scriptedQueryChain(results: QueryResults[]) {
  const chain: Record<string, (...args: unknown[]) => unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    groupBy: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    as: () => chain,
    all: () => results.shift() ?? [],
  };
  return { select: () => chain };
}

function trackerWith(results: QueryResults[]): AttributionTrackerDO {
  const tracker = Object.create(AttributionTrackerDO.prototype) as AttributionTrackerDO;
  // The Durable Object's private drizzle handle is the only seam here; the fake
  // serves the query rows each method consumes, and the methods run unchanged.
  const internals: { db: unknown } = tracker as unknown as { db: unknown };
  internals.db = scriptedQueryChain(results);
  return tracker;
}

function metadata(branch: string, id: number): AttributionsMetadataSelect {
  return {
    id,
    user_id: 'user-1',
    project_id: 'project-1',
    organization_id: 'org-1',
    branch,
    file_path: 'src/index.ts',
    status: 'accepted',
    task_id: null,
    created_at: `2026-10-30 10:00:0${id}`,
  };
}

const env = () =>
  ({
    ENVIRONMENT: 'development',
    ADMIN_SECRET: { get: async () => ADMIN_SECRET },
  }) as unknown as HonoContext['Bindings'];

describe('AttributionTrackerDO reads', () => {
  it('groups line numbers under any stored hash string', () => {
    const tracker = trackerWith([
      [
        { id: 1, line_hash: 'constructor', line_number: 4 },
        { id: 1, line_hash: 'constructor', line_number: 9 },
        { id: 1, line_hash: '__proto__', line_number: 2 },
        { id: 1, line_hash: '9f2c0b7d1e4a5c6b8d0f1a2b3c4d5e6f7a8b9c0d', line_number: 7 },
      ],
    ]);

    const { lines_added: linesAdded } = tracker.getLinesAddedByHash(TARGET);

    expect(Object.keys(linesAdded)).toEqual([
      'constructor',
      '__proto__',
      '9f2c0b7d1e4a5c6b8d0f1a2b3c4d5e6f7a8b9c0d',
    ]);
    expect(linesAdded['constructor']).toEqual([4, 9]);
    expect(Object.hasOwn(linesAdded, '__proto__')).toBe(true);
    expect(linesAdded['__proto__']).toEqual([2]);
    expect(linesAdded['9f2c0b7d1e4a5c6b8d0f1a2b3c4d5e6f7a8b9c0d']).toEqual([7]);

    const roundTripped: Record<string, number[]> = JSON.parse(JSON.stringify(linesAdded));
    expect(Object.keys(roundTripped)).toEqual([
      'constructor',
      '__proto__',
      '9f2c0b7d1e4a5c6b8d0f1a2b3c4d5e6f7a8b9c0d',
    ]);
    expect(roundTripped['constructor']).toEqual([4, 9]);
    expect(roundTripped['__proto__']).toEqual([2]);
  });

  it('counts any stored branch string as data', () => {
    const rows = [metadata('constructor', 1), metadata('__proto__', 2), metadata('main', 3)];
    const summaryGroups = [
      {
        status: 'accepted',
        branch: 'constructor',
        attributions: 1,
        lines_added: 1,
        lines_removed: 0,
      },
      {
        status: 'accepted',
        branch: '__proto__',
        attributions: 1,
        lines_added: 0,
        lines_removed: 0,
      },
      { status: 'accepted', branch: 'main', attributions: 1, lines_added: 0, lines_removed: 0 },
    ];
    const addedLines = [
      { id: 1, attributions_metadata_id: 1, line_number: 1, line_hash: 'constructor' },
    ];
    const tracker = trackerWith([rows, summaryGroups, summaryGroups, addedLines, []]);

    const { summary } = tracker.getDebugData(TARGET);

    expect(summary.total_attributions).toBe(3);
    expect(Object.keys(summary.by_branch)).toEqual(['constructor', '__proto__', 'main']);
    expect(summary.by_branch['constructor']).toBe(1);
    expect(Object.hasOwn(summary.by_branch, '__proto__')).toBe(true);
    expect(summary.by_branch['__proto__']).toBe(1);
    expect(summary.by_branch['main']).toBe(1);
    expect(summary.by_status).toEqual({ accepted: 3 });

    const roundTripped: Record<string, number> = JSON.parse(JSON.stringify(summary.by_branch));
    expect(roundTripped['constructor']).toBe(1);
    expect(roundTripped['__proto__']).toBe(1);
  });
});

describe('admin attribution routes', () => {
  const request = async (path: string) => {
    const { default: app } = await import('./ai-attribution.worker');
    return app.request(path, { headers: { 'X-Admin-Secret': ADMIN_SECRET } }, env());
  };

  beforeEach(() => {
    mockTracker = undefined;
  });

  it('serves stored hash strings as they are stored', async () => {
    mockTracker = trackerWith([
      [
        { id: 1, line_hash: 'constructor', line_number: 1 },
        { id: 1, line_hash: '__proto__', line_number: 2 },
      ],
    ]);

    const response = await request(
      '/admin/attributions?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts'
    );

    expect(response.status).toBe(200);
    // The worker's own JSON contract, so the assertion reads the parsed body.
    const body = JSON.parse(await response.text()) as {
      data: { lines_added: Record<string, number[]> };
    };
    expect(body.data.lines_added['constructor']).toEqual([1]);
    expect(body.data.lines_added['__proto__']).toEqual([2]);
  });

  it('serves branch counts as numbers for any stored branch string', async () => {
    const rows = [metadata('constructor', 1), metadata('constructor', 2)];
    const summaryGroups = [
      {
        status: 'accepted',
        branch: 'constructor',
        attributions: 2,
        lines_added: 0,
        lines_removed: 0,
      },
    ];
    mockTracker = trackerWith([rows, summaryGroups, summaryGroups, [], []]);

    const response = await request(
      '/admin/debug-data?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts'
    );

    expect(response.status).toBe(200);
    const body = JSON.parse(await response.text()) as {
      data: { summary: { by_branch: Record<string, number> } };
    };
    expect(body.data.summary.by_branch).toEqual({ constructor: 2 });
  });

  it.each(['/admin/attributions', '/admin/attribution-events', '/admin/debug-data'])(
    'rejects an invalid limit or cursor on %s',
    async path => {
      const base = `${path}?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts`;
      for (const invalid of [
        'limit=0',
        'limit=501',
        'limit=abc',
        'cursor=0',
        'cursor=-1',
        'cursor=x',
      ]) {
        const response = await request(`${base}&${invalid}`);
        expect(response.status).toBe(400);
      }
    }
  );

  it('forwards pagination and branch to the tracker and returns page metadata', async () => {
    const page = { next_cursor: 7, has_more: true };
    const stub = {
      getLinesAddedByHash: jest.fn(async () => ({ lines_added: { abc: [1] }, ...page })),
      getAttributionEvents: jest.fn(async () => ({
        events: [{ id: 7, taskId: 'task', lineHashes: ['abc'] }],
        ...page,
      })),
      getDebugData: jest.fn(async () => ({
        attributions: [],
        summary: { total_attributions: 0 },
        instance_summary: { total_attributions: 0 },
        ...page,
      })),
    };
    mockTracker = stub;
    const query =
      'organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts&branch=main&limit=10&cursor=5';

    const attributions = await request(`/admin/attributions?${query}`);
    expect(attributions.status).toBe(200);
    expect(((await attributions.json()) as { data: unknown }).data).toEqual({
      lines_added: { abc: [1] },
      next_cursor: 7,
      has_more: true,
    });
    expect(stub.getLinesAddedByHash).toHaveBeenCalledWith(TARGET, 'main', { limit: 10, cursor: 5 });

    const events = await request(`/admin/attribution-events?${query}`);
    expect(events.status).toBe(200);
    expect(((await events.json()) as { data: unknown }).data).toEqual({
      events: [{ id: 7, taskId: 'task', lineHashes: ['abc'] }],
      next_cursor: 7,
      has_more: true,
    });
    expect(stub.getAttributionEvents).toHaveBeenCalledWith(TARGET, 'main', {
      limit: 10,
      cursor: 5,
    });

    const debug = await request(`/admin/debug-data?${query}`);
    expect(debug.status).toBe(200);
    expect(((await debug.json()) as { data: unknown }).data).toMatchObject({
      next_cursor: 7,
      has_more: true,
    });
    expect(stub.getDebugData).toHaveBeenCalledWith(TARGET, 'main', { limit: 10, cursor: 5 });
  });
});
