jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), {
  virtual: true,
});

jest.mock('./util/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockTracker = {
  trackAttribution: jest.fn(),
  getLinesAddedByHash: jest.fn(),
  getAttributionEvents: jest.fn(),
  getDebugData: jest.fn(),
  deleteAttribution: jest.fn(),
};
const mockGetAttributionTrackerDO = jest.fn();
jest.mock('./dos/AttributionTracker.do', () => ({
  AttributionTrackerDO: class {},
  attributionTrackerKey: () => 'do-key',
  getAttributionTrackerDO: (...args: unknown[]) => mockGetAttributionTrackerDO(...args),
}));

jest.mock('./util/admin-auth', () => ({
  adminAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));

const mockVerifyKiloTokenForResource = jest.fn();
jest.mock('@kilocode/worker-utils/kilo-token-policy', () => ({
  verifyKiloTokenForResource: (...args: unknown[]) => mockVerifyKiloTokenForResource(...args),
}));

const mockGetWorkerDb = jest.fn();
jest.mock('@kilocode/db/client', () => ({
  getWorkerDb: (...args: unknown[]) => mockGetWorkerDb(...args),
}));

jest.mock('drizzle-orm/node-postgres', () => ({
  drizzle: (client: unknown) => client,
}));

import { kilocode_users } from '@kilocode/db/schema';
import type { HonoContext } from './ai-attribution.worker';
import { logger } from './util/logger';

type AccountRow = {
  blockedAt: string | null;
  blockedReason: string | null;
  apiTokenPepper: string | null;
};

const mockDbState: {
  account: AccountRow[];
  membership: { role: string }[];
  failConnect: boolean;
} = {
  account: [],
  membership: [],
  failConnect: false,
};

function createFakeDb() {
  const select = () => {
    let table: unknown;
    const limit = async () => {
      if (table !== kilocode_users) return [];
      const account = mockDbState.account[0];
      if (account === undefined) return [];
      const membership = mockDbState.membership[0];
      return [
        {
          ...account,
          organizationRole: membership?.role ?? null,
          inheritedOrganizationRole: null,
          organizationDeletedAt: null,
          id: '00000000-0000-4000-8000-000000000001',
          domains: [],
          parentOrganizationId: null,
          parentId: null,
          parentDeletedAt: null,
          parentDomains: [],
          parentParentOrganizationId: null,
          workosOrganizationId: null,
          parentWorkosOrganizationId: null,
        },
      ];
    };
    const chain: Record<string, unknown> = {
      from: (value: unknown) => {
        table = value;
        return chain;
      },
      leftJoin: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      limit,
    };
    return chain;
  };
  const db: {
    select: typeof select;
    release: jest.Mock;
    $client: { connect: jest.Mock };
  } = {
    select,
    release: jest.fn(),
    $client: {
      connect: jest.fn(async () => {
        if (mockDbState.failConnect) throw new Error('database unavailable');
        return db;
      }),
    },
  };
  return db;
}

const TRACE_ID = '1234567890abcdef1234567890abcdef';
const OTHER_TRACE_ID = 'abcdef1234567890abcdef1234567890';
const VALID_TRACEPARENT = `00-${TRACE_ID}-1234567890abcdef-01`;
const OTHER_TRACEPARENT = `00-${OTHER_TRACE_ID}-1234567890abcdef-01`;
const VALID_TRACESTATE = 'vendor=value';

const validPayload = (projectId = 'project-1') => ({
  project_id: projectId,
  branch: 'main',
  file_path: 'src/index.ts',
  status: 'accepted' as const,
  task_id: null,
  lines_added: [{ line_number: 1, line_hash: 'a'.repeat(40) }],
  lines_removed: [],
});

const env = () =>
  ({
    ENVIRONMENT: 'development',
    NEXTAUTH_SECRET: { get: async () => 'secret' },
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    ATTRIBUTION_TRACK_ORG_RATE_LIMITER: { limit: jest.fn(async () => ({ success: true })) },
    ATTRIBUTION_TRACK_USER_RATE_LIMITER: { limit: jest.fn(async () => ({ success: true })) },
  }) as unknown as HonoContext['Bindings'];

const infoMock = logger.info as jest.Mock;
const warnMock = logger.warn as jest.Mock;
const errorMock = logger.error as jest.Mock;

function findLog(mock: jest.Mock, message: string): Record<string, unknown> {
  const call = mock.mock.calls.find(entry => entry[0] === message);
  expect(call).toBeDefined();
  return (call?.[1] ?? {}) as Record<string, unknown>;
}

async function loadApp() {
  const { default: app } = await import('./ai-attribution.worker');
  return app;
}

function authorize() {
  mockVerifyKiloTokenForResource.mockResolvedValue({
    version: 3,
    kiloUserId: 'user-1',
    organizationId: 'org-1',
    organizationRole: 'owner',
    apiTokenPepper: null,
  });
}

beforeEach(() => {
  infoMock.mockClear();
  warnMock.mockClear();
  errorMock.mockClear();
  mockGetAttributionTrackerDO.mockReset();
  mockGetAttributionTrackerDO.mockImplementation(() => mockTracker);
  for (const fn of Object.values(mockTracker)) fn.mockReset();
  mockVerifyKiloTokenForResource.mockReset();
  authorize();
  mockDbState.account = [{ blockedAt: null, blockedReason: null, apiTokenPepper: null }];
  mockDbState.membership = [{ role: 'owner' }];
  mockDbState.failConnect = false;
  mockGetWorkerDb.mockReset();
  mockGetWorkerDb.mockImplementation(() => createFakeDb());
});

describe('ai-attribution W3C trace context logging', () => {
  it('correlates auth and track body warnings with the validated trace id', async () => {
    const app = await loadApp();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError('stream ended early'));
      },
    });

    const response = await app.request(
      '/attributions/track',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          traceparent: VALID_TRACEPARENT,
          tracestate: VALID_TRACESTATE,
        },
        body: stream as unknown as BodyInit,
        duplex: 'half',
      } as RequestInit,
      env()
    );

    expect(response.status).toBe(400);
    expect(findLog(infoMock, 'Request authenticated')).toMatchObject({ traceId: TRACE_ID });
    const warning = findLog(warnMock, 'Attribution tracking request ended before completion');
    expect(warning).toMatchObject({
      traceId: TRACE_ID,
      operation: 'read_track_body',
      statusCode: 400,
    });
    expect(JSON.stringify(warnMock.mock.calls)).not.toContain(VALID_TRACESTATE);
  });

  it('correlates track, admin, and unhandled error logs with the trace id', async () => {
    const app = await loadApp();
    const headers = { traceparent: VALID_TRACEPARENT };

    mockTracker.trackAttribution.mockRejectedValueOnce(new Error('tracking failed'));
    const trackResponse = await app.request(
      '/attributions/track',
      {
        method: 'POST',
        headers: { ...headers, Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify(validPayload()),
      },
      env()
    );
    expect(trackResponse.status).toBe(500);
    expect(findLog(errorMock, 'Failed to track attribution')).toMatchObject({
      traceId: TRACE_ID,
      operation: 'track_attribution',
    });

    mockTracker.getLinesAddedByHash.mockRejectedValueOnce(new Error('admin failed'));
    const adminResponse = await app.request(
      '/admin/attributions?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts',
      { headers },
      env()
    );
    expect(adminResponse.status).toBe(500);
    expect(findLog(errorMock, 'Failed to get attributions')).toMatchObject({
      traceId: TRACE_ID,
      operation: 'get_attributions',
    });

    mockGetAttributionTrackerDO.mockImplementationOnce(() => {
      throw new TypeError('tracker lookup failed');
    });
    const unhandledResponse = await app.request(
      '/attributions/track',
      {
        method: 'POST',
        headers: { ...headers, Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify(validPayload()),
      },
      env()
    );
    expect(unhandledResponse.status).toBe(500);
    expect(findLog(errorMock, 'Unhandled error')).toMatchObject({
      traceId: TRACE_ID,
      operation: 'unhandled_error',
    });
  });

  it('keeps a valid traceparent when tracestate is malformed or oversized', async () => {
    const app = await loadApp();
    mockTracker.trackAttribution.mockRejectedValue(new Error('tracking failed'));

    for (const tracestate of ['bad\u0007value', 'x'.repeat(513)]) {
      errorMock.mockClear();
      const response = await app.request(
        '/attributions/track',
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token',
            'Content-Type': 'application/json',
            traceparent: VALID_TRACEPARENT,
            tracestate,
          },
          body: JSON.stringify(validPayload()),
        },
        env()
      );

      expect(response.status).toBe(500);
      expect(findLog(errorMock, 'Failed to track attribution')).toMatchObject({
        traceId: TRACE_ID,
      });
      expect(JSON.stringify(errorMock.mock.calls)).not.toContain(tracestate);
    }
  });

  it('omits the trace id when traceparent is absent or malformed', async () => {
    const app = await loadApp();
    const traceparents = [
      undefined,
      `ff-${TRACE_ID}-1234567890abcdef-01`,
      `00-${'0'.repeat(32)}-1234567890abcdef-01`,
      `00-${TRACE_ID}-${'0'.repeat(16)}-01`,
      'not-a-traceparent',
    ];

    for (const traceparent of traceparents) {
      infoMock.mockClear();
      const headers: Record<string, string> = {
        Authorization: 'Bearer token',
        tracestate: VALID_TRACESTATE,
      };
      if (traceparent !== undefined) headers.traceparent = traceparent;

      const response = await app.request('/attributions/whoami', { headers }, env());
      expect(response.status).toBe(200);
      const authentication = findLog(infoMock, 'Request authenticated');
      expect(authentication).not.toHaveProperty('traceId');
      expect(JSON.stringify(infoMock.mock.calls)).not.toContain(VALID_TRACESTATE);
    }
  });

  it('correlates authentication and identity failures with the trace id', async () => {
    const app = await loadApp();
    const headers = { traceparent: VALID_TRACEPARENT };

    const unauthenticated = await app.request('/attributions/whoami', { headers }, env());
    expect(unauthenticated.status).toBe(401);
    expect(findLog(warnMock, 'Authentication failed')).toMatchObject({ traceId: TRACE_ID });

    mockDbState.failConnect = true;
    const unavailable = await app.request(
      '/attributions/whoami',
      { headers: { ...headers, Authorization: 'Bearer token' } },
      env()
    );
    expect(unavailable.status).toBe(503);
    expect(findLog(errorMock, 'Account check failed')).toMatchObject({ traceId: TRACE_ID });

    mockDbState.failConnect = false;
    mockDbState.membership = [];
    const refused = await app.request(
      '/attributions/whoami',
      { headers: { ...headers, Authorization: 'Bearer token' } },
      env()
    );
    expect(refused.status).toBe(403);
    expect(findLog(warnMock, 'Attribution identity refused')).toMatchObject({
      traceId: TRACE_ID,
      reason: 'membership_missing',
    });
  });

  it('isolates trace ids across concurrent requests', async () => {
    const app = await loadApp();
    const gates = new Map<string, () => void>();
    const waits = new Map<string, Promise<void>>();
    for (const projectId of ['project-a', 'project-b']) {
      let release: () => void = () => {};
      waits.set(
        projectId,
        new Promise<void>(resolve => {
          release = resolve;
        })
      );
      gates.set(projectId, release);
    }
    mockTracker.trackAttribution.mockImplementation(async (payload: { project_id: string }) => {
      await waits.get(payload.project_id);
      throw new Error(`failed ${payload.project_id}`);
    });

    const request = (projectId: string, traceparent: string) =>
      app.request(
        '/attributions/track',
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer token',
            'Content-Type': 'application/json',
            traceparent,
          },
          body: JSON.stringify(validPayload(projectId)),
        },
        env()
      );

    const first = request('project-a', VALID_TRACEPARENT);
    const second = request('project-b', OTHER_TRACEPARENT);
    await new Promise(resolve => setTimeout(resolve, 0));
    gates.get('project-b')?.();
    gates.get('project-a')?.();

    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status)).toEqual([500, 500]);

    const failures = errorMock.mock.calls
      .filter(call => call[0] === 'Failed to track attribution')
      .map(call => call[1] as Record<string, unknown>);
    expect(failures).toHaveLength(2);
    expect(failures.find(fields => fields.project_id === 'project-a')).toMatchObject({
      traceId: TRACE_ID,
    });
    expect(failures.find(fields => fields.project_id === 'project-b')).toMatchObject({
      traceId: OTHER_TRACE_ID,
    });
  });
});
