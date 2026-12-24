import type * as KFactoryAdapter from '@/lib/kfactory/adapter';
import { KFactoryHandoffCursorError } from '@/lib/kfactory/handoffs';

const mockAdmit = jest.fn();
const mockListHandoffs = jest.fn();
const mockPublishHandoff = jest.fn();
const mockGetHandoff = jest.fn();
const mockGetHandoffRevision = jest.fn();
const mockGetDiscovery = jest.fn();

jest.mock('@/lib/kfactory/adapter', () => {
  const actual = jest.requireActual<typeof KFactoryAdapter>('@/lib/kfactory/adapter');
  return {
    ...actual,
    admitKFactoryApiRequest: (...args: unknown[]) => mockAdmit(...args),
  };
});
jest.mock('@/lib/kfactory/handoff-runtime', () => ({
  listKFactoryHandoffsForOwner: (...args: unknown[]) => mockListHandoffs(...args),
  publishKFactoryHandoffForOwner: (...args: unknown[]) => mockPublishHandoff(...args),
  getKFactoryHandoffForOwner: (...args: unknown[]) => mockGetHandoff(...args),
  getKFactoryHandoffRevisionForOwner: (...args: unknown[]) => mockGetHandoffRevision(...args),
  getKFactoryUnitDiscoveryForOwner: (...args: unknown[]) => mockGetDiscovery(...args),
}));

const ownerId = 'github-owner';
const taskId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const handoffId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const revisionId = 'b9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b22';
const publicationId = 'c9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b23';
const createdAt = '2026-12-23T00:00:00.000Z';
const revisionSummary = {
  id: revisionId,
  handoffId,
  taskId,
  producerUnitId: 'A',
  version: 2,
  kind: 'final',
  attemptId: null,
  outputPublicationIds: [publicationId],
  implementationRefs: [{ kind: 'branch', value: 'sf/demo' }],
  createdBy: ownerId,
  createdAt,
};
const summary = {
  id: handoffId,
  taskId,
  producerUnitId: 'A',
  version: 2,
  currentRevision: revisionSummary,
  createdAt,
  updatedAt: createdAt,
};
const fullHandoff = {
  ...summary,
  currentRevision: {
    ...revisionSummary,
    summary: 'handoff summary text',
    notes: 'handoff notes text',
    outputs: [],
  },
  revisions: [revisionSummary],
};
const fullRevision = {
  ...revisionSummary,
  summary: 'handoff summary text',
  notes: 'handoff notes text',
  outputs: [],
};
const discovery = {
  taskId,
  unitId: 'B',
  handoff: null,
  revisions: [],
  dependencies: [],
  unitResults: [],
};
const publishBody = {
  unitId: 'A',
  expectedVersion: 0,
  kind: 'intermediate',
  summary: 'summary text',
  notes: 'notes text',
  outputPublicationIds: [publicationId],
  implementationRefs: [{ kind: 'branch', value: 'sf/demo' }],
};

function jsonRequest(
  url: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    rawBody?: string;
  } = {}
) {
  return new Request(url, {
    method: options.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...options.headers },
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined,
  });
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

const collectionRoute = () => import('@/app/api/kfactory/tasks/[taskId]/handoffs/route');
const itemRoute = () => import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/route');
const revisionRoute = () =>
  import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/revisions/[revisionId]/route');
const discoveryRoute = () =>
  import('@/app/api/kfactory/tasks/[taskId]/units/[unitId]/discovery/route');

const taskParams = () => ({ params: Promise.resolve({ taskId }) });
const handoffParams = () => ({ params: Promise.resolve({ taskId, handoffId }) });
const revisionParams = () => ({ params: Promise.resolve({ taskId, handoffId, revisionId }) });
const discoveryParams = (unitId = 'B') => ({
  params: Promise.resolve({ taskId, unitId }),
});

describe('KFactory handoff and discovery routes', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmit.mockResolvedValue({ allowed: true, ownerId, credential: 'bearer' });
  });

  it('rejects HEAD without admitting', async () => {
    const routes = [
      { head: (await collectionRoute()).HEAD, allow: 'GET, POST, OPTIONS' },
      { head: (await itemRoute()).HEAD, allow: 'GET, OPTIONS' },
      { head: (await revisionRoute()).HEAD, allow: 'GET, OPTIONS' },
      { head: (await discoveryRoute()).HEAD, allow: 'GET, OPTIONS' },
    ];
    for (const route of routes) {
      const response = route.head();
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe(route.allow);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(mockAdmit).not.toHaveBeenCalled();
  });

  it('passes admission refusals through unchanged and never calls storage', async () => {
    const refusal = new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
    mockAdmit.mockResolvedValue({ allowed: false, response: refusal });
    const collection = await collectionRoute();
    const item = await itemRoute();
    const revision = await revisionRoute();
    const discovery = await discoveryRoute();
    const responses = await Promise.all([
      collection.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/handoffs`),
        taskParams()
      ),
      collection.POST(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/handoffs`, {
          method: 'POST',
          headers: { 'idempotency-key': 'handoff-key' },
          body: publishBody,
        }),
        taskParams()
      ),
      item.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/handoffs/${handoffId}`),
        handoffParams()
      ),
      revision.GET(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/handoffs/${handoffId}/revisions/${revisionId}`
        ),
        revisionParams()
      ),
      discovery.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/units/B/discovery`),
        discoveryParams()
      ),
    ]);
    for (const response of responses) expect(response).toBe(refusal);
    for (const mock of [
      mockListHandoffs,
      mockPublishHandoff,
      mockGetHandoff,
      mockGetHandoffRevision,
      mockGetDiscovery,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('lists handoffs with query bounds and cursor mapping', async () => {
    mockListHandoffs.mockResolvedValue({ status: 'ok', handoffs: [summary], nextCursor: null });
    const { GET } = await collectionRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/handoffs`;
    const ok = await GET(
      jsonRequest(`${url}?unitId=A&kind=final&limit=25&cursor=${handoffId}`),
      taskParams()
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ handoffs: [summary], nextCursor: null });
    expect(mockListHandoffs).toHaveBeenCalledWith(ownerId, taskId, {
      unitId: 'A',
      kind: 'final',
      limit: 25,
      cursor: handoffId,
    });
    mockListHandoffs.mockRejectedValueOnce(new KFactoryHandoffCursorError());
    await expectErrorResponse(
      await GET(jsonRequest(`${url}?cursor=not-a-uuid`), taskParams()),
      400,
      'invalid_cursor'
    );
    for (const query of ['?limit=0', '?limit=101', '?unitId=bad%20unit', '?kind=unknown']) {
      await expectErrorResponse(
        await GET(jsonRequest(`${url}${query}`), taskParams()),
        400,
        'invalid_request'
      );
    }
    for (const result of [{ status: 'invalid_request' }, { status: 'not_found' }] as const) {
      mockListHandoffs.mockResolvedValueOnce(result);
      await expectErrorResponse(
        await GET(jsonRequest(url), taskParams()),
        result.status === 'invalid_request' ? 400 : 404,
        result.status
      );
    }
    mockListHandoffs.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(await GET(jsonRequest(url), taskParams()), 503, 'unavailable');
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/kfactory/tasks/not-a-uuid/handoffs'), {
        params: Promise.resolve({ taskId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
  });

  it('publishes handoffs with validation, idempotency and conflict mapping', async () => {
    const { POST } = await collectionRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/handoffs`;
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST', body: publishBody }), taskParams()),
      400,
      'invalid_idempotency_key'
    );
    mockAdmit.mockResolvedValueOnce({ allowed: true, ownerId, credential: 'browser' });
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'handoff-key', origin: 'https://evil.example' },
          body: publishBody,
        }),
        taskParams()
      ),
      403,
      'cross_origin_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'handoff-key' },
          rawBody: '{',
        }),
        taskParams()
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'handoff-key' },
          rawBody: 'x'.repeat(2 * 1024 * 1024 + 1),
        }),
        taskParams()
      ),
      413,
      'payload_too_large'
    );
    for (const invalidBody of [
      { ...publishBody, kind: 'unknown' },
      { ...publishBody, expectedVersion: -1 },
      { ...publishBody, summary: '' },
      { ...publishBody, notes: 'nul\u0000byte' },
      { ...publishBody, outputPublicationIds: [publicationId, publicationId] },
      { ...publishBody, implementationRefs: [{ kind: 'branch', value: 'x'.repeat(501) }] },
      { ...publishBody, implementationRefs: [{ kind: 'commit', ref: 'missing-value' }] },
      { ...publishBody, extra: true },
    ]) {
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'handoff-key' },
            body: invalidBody,
          }),
          taskParams()
        ),
        400,
        'invalid_request'
      );
    }
    for (const [result, status] of [
      [{ status: 'applied', response: summary }, 201],
      [{ status: 'replayed', response: summary }, 200],
    ] as const) {
      mockPublishHandoff.mockResolvedValueOnce(result);
      const response = await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'handoff-key' },
          body: publishBody,
        }),
        taskParams()
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual(summary);
    }
    expect(mockPublishHandoff).toHaveBeenLastCalledWith(
      ownerId,
      taskId,
      'handoff-key',
      publishBody
    );
    for (const [status, expectedStatus, expectedError] of [
      ['invalid_request', 400, 'invalid_request'],
      ['not_found', 404, 'not_found'],
      ['wrong_producer', 409, 'wrong_producer'],
      ['stale_version', 409, 'stale_version'],
      ['unverified_attempt', 409, 'unverified_attempt'],
      ['conflict', 409, 'idempotency_conflict'],
    ] as const) {
      mockPublishHandoff.mockResolvedValueOnce({ status });
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'handoff-key' },
            body: publishBody,
          }),
          taskParams()
        ),
        expectedStatus,
        expectedError
      );
    }
    mockPublishHandoff.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'handoff-key' },
          body: publishBody,
        }),
        taskParams()
      ),
      503,
      'unavailable'
    );
  });

  it('reads current handoffs, exact revisions and unit discovery', async () => {
    const item = await itemRoute();
    const itemUrl = `https://example.com/api/kfactory/tasks/${taskId}/handoffs/${handoffId}`;
    mockGetHandoff.mockResolvedValueOnce(fullHandoff);
    const read = await item.GET(jsonRequest(itemUrl), handoffParams());
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toEqual(fullHandoff);
    expect(mockGetHandoff).toHaveBeenCalledWith(ownerId, taskId, handoffId);
    mockGetHandoff.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await item.GET(jsonRequest(itemUrl), handoffParams()),
      404,
      'not_found'
    );
    mockGetHandoff.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await item.GET(jsonRequest(itemUrl), handoffParams()),
      503,
      'unavailable'
    );
    await expectErrorResponse(
      await item.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/handoffs/not-a-uuid`),
        { params: Promise.resolve({ taskId, handoffId: 'not-a-uuid' }) }
      ),
      404,
      'not_found'
    );

    const revision = await revisionRoute();
    const revisionUrl = `${itemUrl}/revisions/${revisionId}`;
    mockGetHandoffRevision.mockResolvedValueOnce(fullRevision);
    const revisionRead = await revision.GET(jsonRequest(revisionUrl), revisionParams());
    expect(revisionRead.status).toBe(200);
    await expect(revisionRead.json()).resolves.toEqual(fullRevision);
    expect(mockGetHandoffRevision).toHaveBeenCalledWith(ownerId, taskId, handoffId, revisionId);
    mockGetHandoffRevision.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await revision.GET(jsonRequest(revisionUrl), revisionParams()),
      404,
      'not_found'
    );
    mockGetHandoffRevision.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await revision.GET(jsonRequest(revisionUrl), revisionParams()),
      503,
      'unavailable'
    );

    const discoveryRoutes = await discoveryRoute();
    const discoveryUrl = `https://example.com/api/kfactory/tasks/${taskId}/units/B/discovery`;
    mockGetDiscovery.mockResolvedValueOnce(discovery);
    const discoveryRead = await discoveryRoutes.GET(jsonRequest(discoveryUrl), discoveryParams());
    expect(discoveryRead.status).toBe(200);
    await expect(discoveryRead.json()).resolves.toEqual(discovery);
    expect(mockGetDiscovery).toHaveBeenCalledWith(ownerId, taskId, 'B');
    mockGetDiscovery.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await discoveryRoutes.GET(jsonRequest(discoveryUrl), discoveryParams()),
      404,
      'not_found'
    );
    mockGetDiscovery.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await discoveryRoutes.GET(jsonRequest(discoveryUrl), discoveryParams()),
      503,
      'unavailable'
    );
    await expectErrorResponse(
      await discoveryRoutes.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/units/bad%20unit/discovery`),
        discoveryParams('bad unit')
      ),
      404,
      'not_found'
    );
  });
});
