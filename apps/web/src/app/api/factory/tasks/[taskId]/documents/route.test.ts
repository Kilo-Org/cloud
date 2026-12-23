import { FactoryDocumentCursorError } from '@/lib/factory/documents';

const mockAdmitFactoryApiRequest = jest.fn();
const mockListFactoryDocumentsForOwner = jest.fn();
const mockCreateFactoryDocumentForOwner = jest.fn();
const mockGetFactoryDocumentForOwner = jest.fn();
const mockReviseFactoryDocumentForOwner = jest.fn();
const mockRetireFactoryDocumentForOwner = jest.fn();
const mockReadFactoryDocumentRevisionForOwner = jest.fn();
const mockDownloadFactoryDocumentRevisionForOwner = jest.fn();

jest.mock('@/lib/factory/api-access', () => ({
  admitFactoryApiRequest: mockAdmitFactoryApiRequest,
}));
jest.mock('@/lib/factory/runtime', () => ({
  listFactoryDocumentsForOwner: mockListFactoryDocumentsForOwner,
  createFactoryDocumentForOwner: mockCreateFactoryDocumentForOwner,
  getFactoryDocumentForOwner: mockGetFactoryDocumentForOwner,
  reviseFactoryDocumentForOwner: mockReviseFactoryDocumentForOwner,
  retireFactoryDocumentForOwner: mockRetireFactoryDocumentForOwner,
  readFactoryDocumentRevisionForOwner: mockReadFactoryDocumentRevisionForOwner,
  downloadFactoryDocumentRevisionForOwner: mockDownloadFactoryDocumentRevisionForOwner,
}));

const ownerId = 'github-owner';
const taskId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const documentId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const revisionId = 'f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a';
const otherRevisionId = '8b82e2a1-0c0a-4b78-b709-1d1afca32f7a';
const createdAt = '2026-12-22T00:00:00.000Z';
const updatedAt = '2026-12-22T00:01:00.000Z';
const summary = {
  id: documentId,
  taskId,
  scope: 'task' as const,
  unitId: null,
  name: 'docs/prd.md',
  version: 1,
  currentRevision: {
    id: revisionId,
    version: 1,
    role: 'prd',
    mediaType: 'text/markdown',
    createdBy: ownerId,
    createdAt,
  },
  retiredAt: null,
  createdAt,
  updatedAt,
};
const documentRead = {
  ...summary,
  revisions: [summary.currentRevision],
  content: '# Private PRD\n',
};
const revisionRead = {
  id: revisionId,
  documentId,
  taskId,
  version: 1,
  role: 'prd',
  mediaType: 'text/markdown',
  content: '# Private PRD\n',
  createdBy: ownerId,
  createdAt,
};
const createBody = {
  name: 'docs/prd.md',
  role: 'prd',
  mediaType: 'text/markdown',
  content: '# Private PRD\n',
};
const reviseBody = {
  expectedVersion: 1,
  content: '# Revised PRD\n',
};
const retireBody = { expectedVersion: 1 };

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

async function collectionRoute() {
  return import('@/app/api/factory/tasks/[taskId]/documents/route');
}
async function itemRoute() {
  return import('@/app/api/factory/tasks/[taskId]/documents/[documentId]/route');
}
async function retireRoute() {
  return import('@/app/api/factory/tasks/[taskId]/documents/[documentId]/retire/route');
}
async function revisionRoute() {
  return import('@/app/api/factory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/route');
}
async function downloadRoute() {
  return import('@/app/api/factory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

function params() {
  return { params: Promise.resolve({ taskId, documentId, revisionId }) };
}

describe('Factory document routes', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmitFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      credential: 'bearer',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects HEAD on every JSON document route without admitting', async () => {
    const routes = [
      { head: (await collectionRoute()).HEAD, allow: 'GET, POST, OPTIONS' },
      { head: (await itemRoute()).HEAD, allow: 'GET, PATCH, OPTIONS' },
      { head: (await retireRoute()).HEAD, allow: 'POST, OPTIONS' },
      { head: (await revisionRoute()).HEAD, allow: 'GET, OPTIONS' },
    ];
    for (const route of routes) {
      const response = route.head();
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe(route.allow);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(mockAdmitFactoryApiRequest).not.toHaveBeenCalled();
  });

  it('passes admission refusals through unchanged and never calls storage', async () => {
    const refusal = new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
    mockAdmitFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });
    const { GET: list, POST: create } = await collectionRoute();
    const { GET: getDocument, PATCH } = await itemRoute();
    const { POST: retire } = await retireRoute();
    const { GET: getRevision } = await revisionRoute();
    const { HEAD: headDownload, GET: download } = await downloadRoute();
    const responses = await Promise.all([
      list(jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents`), params()),
      create(
        jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents`, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: createBody,
        }),
        params()
      ),
      getDocument(
        jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents/${documentId}`),
        params()
      ),
      PATCH(
        jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents/${documentId}`, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: reviseBody,
        }),
        params()
      ),
      retire(
        jsonRequest(
          `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}/retire`,
          {
            method: 'POST',
            headers: { 'idempotency-key': 'retire-key' },
            body: retireBody,
          }
        ),
        params()
      ),
      getRevision(
        jsonRequest(
          `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}`
        ),
        params()
      ),
      download(
        jsonRequest(
          `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}/download`
        ),
        params()
      ),
    ]);
    for (const response of responses) expect(response).toBe(refusal);
    const headResponse = await headDownload(
      jsonRequest(
        `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}/download`,
        { method: 'HEAD' }
      ),
      params()
    );
    expect(headResponse.status).toBe(404);
    expect(headResponse.headers.get('cache-control')).toBe('private, no-store');
    for (const mock of [
      mockListFactoryDocumentsForOwner,
      mockCreateFactoryDocumentForOwner,
      mockGetFactoryDocumentForOwner,
      mockReviseFactoryDocumentForOwner,
      mockRetireFactoryDocumentForOwner,
      mockReadFactoryDocumentRevisionForOwner,
      mockDownloadFactoryDocumentRevisionForOwner,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('lists documents with bounded query parsing and cursor error mapping', async () => {
    mockListFactoryDocumentsForOwner.mockResolvedValue({
      status: 'ok',
      documents: [summary],
      nextCursor: null,
    });
    const { GET } = await collectionRoute();
    const ok = await GET(
      jsonRequest(
        `https://example.com/api/factory/tasks/${taskId}/documents?unitId=A&role=prd&status=all&limit=5&cursor=${revisionId}`
      ),
      params()
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ documents: [summary], nextCursor: null });
    expect(mockListFactoryDocumentsForOwner).toHaveBeenCalledWith(ownerId, taskId, {
      unitId: 'A',
      role: 'prd',
      status: 'all',
      limit: 5,
      cursor: revisionId,
    });

    mockListFactoryDocumentsForOwner.mockRejectedValueOnce(new FactoryDocumentCursorError());
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents?cursor=not-a-uuid`),
        params()
      ),
      400,
      'invalid_cursor'
    );

    for (const query of [
      '?limit=0',
      '?limit=101',
      '?limit=abc',
      '?status=deleted',
      '?unitId=bad%20unit',
      '?role=Bad_Role',
    ]) {
      await expectErrorResponse(
        await GET(
          jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents${query}`),
          params()
        ),
        400,
        'invalid_request'
      );
    }

    mockListFactoryDocumentsForOwner.mockResolvedValueOnce({ status: 'not_found' });
    await expectErrorResponse(
      await GET(jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents`), params()),
      404,
      'not_found'
    );
    mockListFactoryDocumentsForOwner.mockResolvedValueOnce({ status: 'invalid_request' });
    await expectErrorResponse(
      await GET(jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents`), params()),
      400,
      'invalid_request'
    );
    mockListFactoryDocumentsForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await GET(jsonRequest(`https://example.com/api/factory/tasks/${taskId}/documents`), params()),
      503,
      'unavailable'
    );
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/factory/tasks/not-a-uuid/documents'), {
        params: Promise.resolve({ taskId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
  });

  it('creates documents with idempotency, bounds and result mapping', async () => {
    const { POST } = await collectionRoute();
    const url = `https://example.com/api/factory/tasks/${taskId}/documents`;
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST', body: createBody }), params()),
      400,
      'invalid_idempotency_key'
    );
    mockAdmitFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      credential: 'browser',
    });
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key', origin: 'https://evil.example' },
          body: createBody,
        }),
        params()
      ),
      403,
      'cross_origin_request'
    );
    mockAdmitFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      credential: 'bearer',
    });
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          rawBody: `{`,
        }),
        params()
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          rawBody: 'x'.repeat(2 * 1024 * 1024 + 1),
        }),
        params()
      ),
      413,
      'payload_too_large'
    );

    const cases = [
      { result: { status: 'applied', response: summary }, status: 201 },
      { result: { status: 'replayed', response: summary }, status: 200 },
    ] as const;
    for (const entry of cases) {
      mockCreateFactoryDocumentForOwner.mockResolvedValueOnce(entry.result);
      const response = await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: createBody,
        }),
        params()
      );
      expect(response.status).toBe(entry.status);
      await expect(response.json()).resolves.toEqual(summary);
    }
    expect(mockCreateFactoryDocumentForOwner).toHaveBeenCalledWith(ownerId, taskId, 'create-key', {
      name: 'docs/prd.md',
      role: 'prd',
      mediaType: 'text/markdown',
      content: '# Private PRD\n',
    });

    for (const [status, expectedStatus, expectedError] of [
      ['invalid_request', 400, 'invalid_request'],
      ['not_found', 404, 'not_found'],
      ['name_conflict', 409, 'name_conflict'],
      ['limit_reached', 409, 'limit_reached'],
      ['conflict', 409, 'idempotency_conflict'],
    ] as const) {
      mockCreateFactoryDocumentForOwner.mockResolvedValueOnce({ status });
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'create-key' },
            body: createBody,
          }),
          params()
        ),
        expectedStatus,
        expectedError
      );
    }
    mockCreateFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: createBody,
        }),
        params()
      ),
      503,
      'unavailable'
    );
  });

  it('reads and revises documents with stale, retired and conflict mapping', async () => {
    const { GET, PATCH } = await itemRoute();
    const url = `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}`;
    mockGetFactoryDocumentForOwner.mockResolvedValueOnce(documentRead);
    const read = await GET(jsonRequest(url), params());
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toEqual(documentRead);
    expect(mockGetFactoryDocumentForOwner).toHaveBeenCalledWith(ownerId, taskId, documentId);
    mockGetFactoryDocumentForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(jsonRequest(url), params()), 404, 'not_found');
    mockGetFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(await GET(jsonRequest(url), params()), 503, 'unavailable');

    await expectErrorResponse(
      await PATCH(jsonRequest(url, { method: 'PATCH', body: reviseBody }), params()),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await PATCH(
        jsonRequest(url, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          rawBody: 'not json',
        }),
        params()
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await PATCH(
        jsonRequest(url, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          rawBody: 'x'.repeat(2 * 1024 * 1024 + 1),
        }),
        params()
      ),
      413,
      'payload_too_large'
    );

    for (const entry of [
      { result: { status: 'applied', response: summary }, status: 200 },
      { result: { status: 'replayed', response: summary }, status: 200 },
    ] as const) {
      mockReviseFactoryDocumentForOwner.mockResolvedValueOnce(entry.result);
      const response = await PATCH(
        jsonRequest(url, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: reviseBody,
        }),
        params()
      );
      expect(response.status).toBe(entry.status);
      await expect(response.json()).resolves.toEqual(summary);
    }
    expect(mockReviseFactoryDocumentForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      documentId,
      'edit-key',
      reviseBody
    );
    for (const [status, expectedStatus, expectedError] of [
      ['invalid_request', 400, 'invalid_request'],
      ['not_found', 404, 'not_found'],
      ['stale_version', 409, 'stale_version'],
      ['document_retired', 409, 'document_retired'],
      ['conflict', 409, 'idempotency_conflict'],
    ] as const) {
      mockReviseFactoryDocumentForOwner.mockResolvedValueOnce({ status });
      await expectErrorResponse(
        await PATCH(
          jsonRequest(url, {
            method: 'PATCH',
            headers: { 'idempotency-key': 'edit-key' },
            body: reviseBody,
          }),
          params()
        ),
        expectedStatus,
        expectedError
      );
    }
    mockReviseFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await PATCH(
        jsonRequest(url, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: reviseBody,
        }),
        params()
      ),
      503,
      'unavailable'
    );
  });

  it('retires documents with idempotency and conflict mapping', async () => {
    const { POST } = await retireRoute();
    const url = `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}/retire`;
    const retired = { ...summary, version: 2, retiredAt: updatedAt };
    mockRetireFactoryDocumentForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: retired,
    });
    const response = await POST(
      jsonRequest(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'retire-key' },
        body: retireBody,
      }),
      params()
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(retired);
    expect(mockRetireFactoryDocumentForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      documentId,
      'retire-key',
      retireBody
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, { method: 'POST', headers: { 'idempotency-key': 'retire-key' } }),
        params()
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(
          `https://example.com/api/factory/tasks/not-a-uuid/documents/${documentId}/retire`,
          {
            method: 'POST',
            headers: { 'idempotency-key': 'retire-key' },
            body: retireBody,
          }
        ),
        { params: Promise.resolve({ taskId: 'not-a-uuid', documentId }) }
      ),
      404,
      'not_found'
    );
    for (const [status, expectedStatus, expectedError] of [
      ['not_found', 404, 'not_found'],
      ['stale_version', 409, 'stale_version'],
      ['document_retired', 409, 'document_retired'],
      ['conflict', 409, 'idempotency_conflict'],
    ] as const) {
      mockRetireFactoryDocumentForOwner.mockResolvedValueOnce({ status });
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'retire-key' },
            body: retireBody,
          }),
          params()
        ),
        expectedStatus,
        expectedError
      );
    }
    mockRetireFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'retire-key' },
          body: retireBody,
        }),
        params()
      ),
      503,
      'unavailable'
    );
  });

  it('reads exact revisions and downloads exact bytes with safe headers', async () => {
    const { GET } = await revisionRoute();
    const revisionUrl = `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}`;
    mockReadFactoryDocumentRevisionForOwner.mockResolvedValueOnce(revisionRead);
    const revisionResponse = await GET(jsonRequest(revisionUrl), params());
    expect(revisionResponse.status).toBe(200);
    await expect(revisionResponse.json()).resolves.toEqual(revisionRead);
    expect(mockReadFactoryDocumentRevisionForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      documentId,
      revisionId
    );
    mockReadFactoryDocumentRevisionForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(jsonRequest(revisionUrl), params()), 404, 'not_found');
    mockReadFactoryDocumentRevisionForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(await GET(jsonRequest(revisionUrl), params()), 503, 'unavailable');

    const { HEAD, GET: download } = await downloadRoute();
    const downloadUrl = `${revisionUrl}/download`;
    mockDownloadFactoryDocumentRevisionForOwner.mockResolvedValueOnce({
      stream: new Response(revisionRead.content).body,
      fileName: 'prd.md',
      mediaType: 'text/markdown',
    });
    const downloaded = await download(jsonRequest(downloadUrl), params());
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get('cache-control')).toBe('private, no-store');
    expect(downloaded.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(downloaded.headers.get('content-disposition')).toBe('attachment; filename="prd.md"');
    expect(downloaded.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(downloaded.text()).resolves.toBe(revisionRead.content);

    const cancel = jest.fn();
    mockDownloadFactoryDocumentRevisionForOwner.mockResolvedValueOnce({
      stream: new ReadableStream({
        cancel,
      }),
      fileName: 'prd.md',
      mediaType: 'text/markdown',
    });
    const headed = await HEAD(jsonRequest(downloadUrl, { method: 'HEAD' }), params());
    expect(headed.status).toBe(200);
    expect(headed.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(headed.headers.get('content-disposition')).toBe('attachment; filename="prd.md"');
    expect(cancel).toHaveBeenCalled();
    await expect(headed.text()).resolves.toBe('');

    mockDownloadFactoryDocumentRevisionForOwner.mockResolvedValueOnce(null);
    const missing = await download(jsonRequest(downloadUrl), params());
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('private, no-store');
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
    mockDownloadFactoryDocumentRevisionForOwner.mockResolvedValueOnce(null);
    const missingHead = await HEAD(jsonRequest(downloadUrl, { method: 'HEAD' }), params());
    expect(missingHead.status).toBe(404);
    expect(missingHead.headers.get('x-content-type-options')).toBe('nosniff');
    mockDownloadFactoryDocumentRevisionForOwner.mockRejectedValueOnce(new Error('down'));
    const failed = await download(jsonRequest(downloadUrl), params());
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('private, no-store');
    expect(failed.headers.get('x-content-type-options')).toBe('nosniff');
    mockDownloadFactoryDocumentRevisionForOwner.mockRejectedValueOnce(new Error('down'));
    const failedHead = await HEAD(jsonRequest(downloadUrl, { method: 'HEAD' }), params());
    expect(failedHead.status).toBe(503);
    expect(failedHead.headers.get('x-content-type-options')).toBe('nosniff');

    mockDownloadFactoryDocumentRevisionForOwner.mockClear();
    const invalid = await download(
      jsonRequest(
        `https://example.com/api/factory/tasks/${taskId}/documents/${documentId}/revisions/not-a-uuid/download`
      ),
      {
        params: Promise.resolve({ taskId, documentId, revisionId: 'not-a-uuid' }),
      }
    );
    expect(invalid.status).toBe(404);
    expect(invalid.headers.get('cache-control')).toBe('private, no-store');
    expect(invalid.headers.get('x-content-type-options')).toBe('nosniff');
    const invalidHead = await HEAD(
      jsonRequest(
        `https://example.com/api/factory/tasks/${taskId}/documents/not-a-uuid/revisions/${otherRevisionId}/download`,
        { method: 'HEAD' }
      ),
      { params: Promise.resolve({ taskId, documentId: 'not-a-uuid', revisionId: otherRevisionId }) }
    );
    expect(invalidHead.status).toBe(404);
    expect(invalidHead.headers.get('cache-control')).toBe('private, no-store');
    expect(invalidHead.headers.get('x-content-type-options')).toBe('nosniff');
    expect(mockDownloadFactoryDocumentRevisionForOwner).not.toHaveBeenCalled();
  });
});
