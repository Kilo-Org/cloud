import type * as KFactoryAdapter from '@/lib/kfactory/adapter';
import { KFactoryContextLinkCursorError } from '@/lib/kfactory/context-links';

const mockAdmit = jest.fn();
const mockListLinks = jest.fn();
const mockCreateLink = jest.fn();
const mockGetLink = jest.fn();

jest.mock('@/lib/kfactory/adapter', () => {
  const actual = jest.requireActual<typeof KFactoryAdapter>('@/lib/kfactory/adapter');
  return {
    ...actual,
    admitKFactoryApiRequest: (...args: unknown[]) => mockAdmit(...args),
  };
});
jest.mock('@/lib/kfactory/handoff-runtime', () => ({
  listKFactoryContextLinksForOwner: (...args: unknown[]) => mockListLinks(...args),
  createKFactoryContextLinkForOwner: (...args: unknown[]) => mockCreateLink(...args),
  getKFactoryContextLinkForOwner: (...args: unknown[]) => mockGetLink(...args),
}));

const ownerId = 'github-owner';
const taskId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const linkId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const publicationId = 'b9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b22';
const documentId = 'c9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b23';
const revisionId = 'd9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b24';
const createdAt = '2026-12-23T00:00:00.000Z';
const unitLink = {
  id: linkId,
  taskId,
  sourceUnitId: 'A',
  targetKind: 'unit',
  targetUnitId: 'B',
  targetPublicationId: null,
  targetDocumentId: null,
  targetDocumentRevisionId: null,
  createdBy: ownerId,
  createdAt,
};
const artifactLink = {
  id: publicationId,
  taskId,
  sourceUnitId: 'A',
  targetKind: 'artifact',
  targetUnitId: null,
  targetPublicationId: publicationId,
  targetDocumentId: documentId,
  targetDocumentRevisionId: revisionId,
  createdBy: ownerId,
  createdAt,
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

const collectionRoute = () => import('@/app/api/kfactory/tasks/[taskId]/context-links/route');
const itemRoute = () => import('@/app/api/kfactory/tasks/[taskId]/context-links/[linkId]/route');

const taskParams = () => ({ params: Promise.resolve({ taskId }) });
const linkParams = () => ({ params: Promise.resolve({ taskId, linkId }) });

describe('KFactory context link routes', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmit.mockResolvedValue({ allowed: true, ownerId, credential: 'bearer' });
  });

  it('rejects HEAD without admitting', async () => {
    const routes = [
      { head: (await collectionRoute()).HEAD, allow: 'GET, POST, OPTIONS' },
      { head: (await itemRoute()).HEAD, allow: 'GET, OPTIONS' },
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
    const responses = await Promise.all([
      collection.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/context-links`),
        taskParams()
      ),
      collection.POST(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/context-links`, {
          method: 'POST',
          headers: { 'idempotency-key': 'link-key' },
          body: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
        }),
        taskParams()
      ),
      item.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/context-links/${linkId}`),
        linkParams()
      ),
    ]);
    for (const response of responses) expect(response).toBe(refusal);
    expect(mockListLinks).not.toHaveBeenCalled();
    expect(mockCreateLink).not.toHaveBeenCalled();
    expect(mockGetLink).not.toHaveBeenCalled();
  });

  it('lists context links with filters, bounds and cursor mapping', async () => {
    mockListLinks.mockResolvedValue({ status: 'ok', contextLinks: [unitLink], nextCursor: null });
    const { GET } = await collectionRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/context-links`;
    const ok = await GET(
      jsonRequest(
        `${url}?sourceUnitId=A&targetUnitId=B&targetPublicationId=${publicationId}&targetKind=unit&limit=10&cursor=${linkId}`
      ),
      taskParams()
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ contextLinks: [unitLink], nextCursor: null });
    expect(mockListLinks).toHaveBeenCalledWith(ownerId, taskId, {
      sourceUnitId: 'A',
      targetUnitId: 'B',
      targetPublicationId: publicationId,
      targetKind: 'unit',
      limit: 10,
      cursor: linkId,
    });
    mockListLinks.mockRejectedValueOnce(new KFactoryContextLinkCursorError());
    await expectErrorResponse(
      await GET(jsonRequest(`${url}?cursor=not-a-uuid`), taskParams()),
      400,
      'invalid_cursor'
    );
    for (const query of [
      '?limit=0',
      '?limit=101',
      '?sourceUnitId=bad%20unit',
      '?targetUnitId=bad%20unit',
      '?targetPublicationId=bad',
      '?targetKind=message',
    ]) {
      await expectErrorResponse(
        await GET(jsonRequest(`${url}${query}`), taskParams()),
        400,
        'invalid_request'
      );
    }
    for (const result of [{ status: 'invalid_request' }, { status: 'not_found' }] as const) {
      mockListLinks.mockResolvedValueOnce(result);
      await expectErrorResponse(
        await GET(jsonRequest(url), taskParams()),
        result.status === 'invalid_request' ? 400 : 404,
        result.status
      );
    }
    mockListLinks.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(await GET(jsonRequest(url), taskParams()), 503, 'unavailable');
  });

  it('creates context links with strict body validation and conflict mapping', async () => {
    const { POST } = await collectionRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/context-links`;
    const unitBody = { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' };
    const artifactBody = {
      sourceUnitId: 'A',
      targetKind: 'artifact',
      targetPublicationId: publicationId,
    };
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST', body: unitBody }), taskParams()),
      400,
      'invalid_idempotency_key'
    );
    mockAdmit.mockResolvedValueOnce({ allowed: true, ownerId, credential: 'browser' });
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'link-key', origin: 'https://evil.example' },
          body: unitBody,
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
          headers: { 'idempotency-key': 'link-key' },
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
          headers: { 'idempotency-key': 'link-key' },
          rawBody: 'x'.repeat(64 * 1024 + 1),
        }),
        taskParams()
      ),
      413,
      'payload_too_large'
    );
    for (const invalidBody of [
      { ...unitBody, targetUnitId: 'bad unit' },
      { ...unitBody, targetPublicationId: publicationId },
      { ...artifactBody, targetUnitId: 'B' },
      { ...artifactBody, targetPublicationId: 'not-a-uuid' },
      { sourceUnitId: 'A', targetKind: 'message', targetUnitId: 'B' },
      { ...unitBody, extra: true },
    ]) {
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'link-key' },
            body: invalidBody,
          }),
          taskParams()
        ),
        400,
        'invalid_request'
      );
    }
    for (const [body, response, status] of [
      [unitBody, unitLink, 201],
      [artifactBody, artifactLink, 200],
    ] as const) {
      mockCreateLink.mockResolvedValueOnce({
        status: status === 201 ? 'applied' : 'replayed',
        response,
      });
      const created = await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'link-key' },
          body,
        }),
        taskParams()
      );
      expect(created.status).toBe(status);
      await expect(created.json()).resolves.toEqual(response);
    }
    expect(mockCreateLink).toHaveBeenLastCalledWith(ownerId, taskId, 'link-key', artifactBody);
    for (const [status, expectedStatus, expectedError] of [
      ['invalid_request', 400, 'invalid_request'],
      ['not_found', 404, 'not_found'],
      ['link_conflict', 409, 'link_conflict'],
      ['conflict', 409, 'idempotency_conflict'],
    ] as const) {
      mockCreateLink.mockResolvedValueOnce({ status });
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'link-key' },
            body: unitBody,
          }),
          taskParams()
        ),
        expectedStatus,
        expectedError
      );
    }
    mockCreateLink.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'link-key' },
          body: unitBody,
        }),
        taskParams()
      ),
      503,
      'unavailable'
    );
  });

  it('reads a single context link with owner-scoped not found mapping', async () => {
    const { GET } = await itemRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/context-links/${linkId}`;
    mockGetLink.mockResolvedValueOnce(unitLink);
    const read = await GET(jsonRequest(url), linkParams());
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toEqual(unitLink);
    expect(mockGetLink).toHaveBeenCalledWith(ownerId, taskId, linkId);
    mockGetLink.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(jsonRequest(url), linkParams()), 404, 'not_found');
    mockGetLink.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(await GET(jsonRequest(url), linkParams()), 503, 'unavailable');
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/context-links/not-a-uuid`),
        { params: Promise.resolve({ taskId, linkId: 'not-a-uuid' }) }
      ),
      404,
      'not_found'
    );
  });
});
