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

import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import type { HonoContext } from './ai-attribution.worker';
import { AttributionTrackerDO } from './dos/AttributionTracker.do';
import type { AttributionsMetadataSelect } from './db/sqlite-schema';
import { ADMIN_READ_ROUTE, AI_ATTRIBUTION_STS_AUDIENCE } from './util/admin-credential';

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const ORIGIN = 'https://ai-attribution.kiloapps.io';
const TARGET = { organization_id: 'org-1', project_id: 'project-1', file_path: 'src/index.ts' };

type QueryResults = unknown[];

function scriptedQueryChain(results: QueryResults[]) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    groupBy: () => chain,
    orderBy: () => chain,
    limit: () => chain,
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
    ENVIRONMENT: 'production',
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: ORIGIN,
  }) as unknown as HonoContext['Bindings'];

describe('AttributionTrackerDO reads', () => {
  it('groups line numbers under any stored hash string', () => {
    const tracker = trackerWith([
      [
        { line_hash: 'constructor', line_number: 4 },
        { line_hash: 'constructor', line_number: 9 },
        { line_hash: '__proto__', line_number: 2 },
        { line_hash: '9f2c0b7d1e4a5c6b8d0f1a2b3c4d5e6f7a8b9c0d', line_number: 7 },
      ],
    ]);

    const linesAdded = tracker.getLinesAddedByHash(TARGET);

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
    const groupRows = [
      { status: 'accepted', branch: 'constructor', count: 1 },
      { status: 'accepted', branch: '__proto__', count: 1 },
      { status: 'accepted', branch: 'main', count: 1 },
    ];
    const addedLines = [
      { id: 1, attributions_metadata_id: 1, line_number: 1, line_hash: 'constructor' },
    ];
    const tracker = trackerWith([
      groupRows,
      groupRows,
      [{ count: 1 }],
      [{ count: 0 }],
      rows,
      addedLines,
      [],
    ]);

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
  let signer: TestSigner;

  beforeAll(async () => {
    signer = await testSigner();
  });

  const request = async (path: string) => {
    const { default: app } = await import('./ai-attribution.worker');
    const bearer = await signToken(
      signer,
      serviceClaims({
        issuer: ISSUER,
        workload: 'web',
        audience: AI_ATTRIBUTION_STS_AUDIENCE,
        scope: ADMIN_READ_ROUTE.scope,
      })
    );
    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    };
    return app.request(path, { headers: { authorization: `Bearer ${bearer}` } }, env(), ctx);
  };

  beforeEach(() => {
    mockTracker = undefined;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === JWKS_URL) return Response.json(signer.jwks);
      return new Response(null, { status: 404 });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('serves stored hash strings as they are stored', async () => {
    mockTracker = trackerWith([
      [
        { line_hash: 'constructor', line_number: 1 },
        { line_hash: '__proto__', line_number: 2 },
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
    const groupRows = [{ status: 'accepted', branch: 'constructor', count: 2 }];
    mockTracker = trackerWith([groupRows, groupRows, [{ count: 0 }], [{ count: 0 }], rows, [], []]);

    const response = await request(
      '/admin/debug-data?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts'
    );

    expect(response.status).toBe(200);
    const body = JSON.parse(await response.text()) as {
      data: { summary: { by_branch: Record<string, number> } };
    };
    expect(body.data.summary.by_branch).toEqual({ constructor: 2 });
  });

  it('serves a bounded page with a cursor when pagination is requested', async () => {
    mockTracker = trackerWith([
      [
        { id: 2, task_id: 'task-2', created_at: '2026-10-30 10:00:02' },
        { id: 1, task_id: 'task-1', created_at: '2026-10-30 10:00:01' },
      ],
      [{ attributions_metadata_id: 2, line_hash: 'b'.repeat(40) }],
    ]);

    const response = await request(
      '/admin/attribution-events?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts&limit=1'
    );

    expect(response.status).toBe(200);
    const body = JSON.parse(await response.text()) as {
      data: {
        events: Array<{
          id: number;
          taskId: string | null;
          lineHashes: string[];
          lineHashCount?: number;
        }>;
        nextCursor: { created_at: string; id: number } | null;
      };
    };
    expect(body.data).toEqual({
      events: [{ id: 2, taskId: 'task-2', lineHashes: ['b'.repeat(40)], lineHashCount: 1 }],
      nextCursor: { created_at: '2026-10-30 10:00:02', id: 2 },
    });
  });

  it('accepts a valid cursor and returns the final page cursor as null', async () => {
    mockTracker = trackerWith([
      [{ id: 1, task_id: 'task-1', created_at: '2026-10-30 10:00:01' }],
      [{ attributions_metadata_id: 1, line_hash: 'a'.repeat(40) }],
    ]);
    const cursor = encodeURIComponent(JSON.stringify({ created_at: '2026-10-30 10:00:02', id: 2 }));

    const response = await request(
      `/admin/attribution-events?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts&limit=50&cursor=${cursor}`
    );

    expect(response.status).toBe(200);
    const body = JSON.parse(await response.text()) as {
      data: {
        events: Array<{
          id: number;
          taskId: string | null;
          lineHashes: string[];
          lineHashCount?: number;
        }>;
        nextCursor: { created_at: string; id: number } | null;
      };
    };
    expect(body.data).toEqual({
      events: [{ id: 1, taskId: 'task-1', lineHashes: ['a'.repeat(40)], lineHashCount: 1 }],
      nextCursor: null,
    });
  });

  it('rejects invalid pagination limits and cursors with HTTP 400', async () => {
    const base =
      '/admin/attribution-events?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts';
    for (const suffix of [
      '&limit=0',
      '&limit=201',
      '&limit=1.5',
      '&cursor=not-json',
      `&cursor=${encodeURIComponent(JSON.stringify({ created_at: '2026-10-30 10:00:02' }))}`,
    ]) {
      const response = await request(`${base}${suffix}`);
      expect(response.status).toBe(400);
    }
  });

  it('preserves the unpaginated attribution events response shape', async () => {
    mockTracker = trackerWith([[{ id: 1, task_id: 'task-1', line_hash: 'a'.repeat(40) }]]);

    const response = await request(
      '/admin/attribution-events?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts'
    );

    expect(response.status).toBe(200);
    const body = JSON.parse(await response.text()) as {
      data: { events: Array<{ id: number; taskId: string | null; lineHashes: string[] }> };
    };
    expect(body.data).toEqual({
      events: [{ id: 1, taskId: 'task-1', lineHashes: ['a'.repeat(40)] }],
    });
  });
});
