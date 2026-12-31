import { KFactoryDocumentCursorError } from '@/lib/kfactory/documents';

const mockAdmitKFactoryApiRequest = jest.fn();
const mockListKFactoryDocumentsForOwner = jest.fn();
const mockCreateKFactoryDocumentForOwner = jest.fn();
const mockGetKFactoryDocumentForOwner = jest.fn();
const mockReviseKFactoryDocumentForOwner = jest.fn();
const mockRetireKFactoryDocumentForOwner = jest.fn();
const mockReadKFactoryDocumentRevisionForOwner = jest.fn();
const mockDownloadKFactoryDocumentRevisionForOwner = jest.fn();
const mockGetKFactoryDocumentRevisionDownloadMetadataForOwner = jest.fn();

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: mockAdmitKFactoryApiRequest,
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  listKFactoryDocumentsForOwner: mockListKFactoryDocumentsForOwner,
  createKFactoryDocumentForOwner: mockCreateKFactoryDocumentForOwner,
  getKFactoryDocumentForOwner: mockGetKFactoryDocumentForOwner,
  reviseKFactoryDocumentForOwner: mockReviseKFactoryDocumentForOwner,
  retireKFactoryDocumentForOwner: mockRetireKFactoryDocumentForOwner,
  readKFactoryDocumentRevisionForOwner: mockReadKFactoryDocumentRevisionForOwner,
  downloadKFactoryDocumentRevisionForOwner: mockDownloadKFactoryDocumentRevisionForOwner,
  getKFactoryDocumentRevisionDownloadMetadataForOwner:
    mockGetKFactoryDocumentRevisionDownloadMetadataForOwner,
}));

const ownerId = 'github-owner';
const actorUserId = 'github-actor';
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
  return import('@/app/api/kfactory/tasks/[taskId]/documents/route');
}
async function itemRoute() {
  return import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/route');
}
async function retireRoute() {
  return import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/retire/route');
}
async function revisionRoute() {
  return import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/route');
}
async function downloadRoute() {
  return import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download/route');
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

describe('KFactory document routes', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmitKFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      actorUserId,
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
    expect(mockAdmitKFactoryApiRequest).not.toHaveBeenCalled();
  });

  it('passes admission refusals through unchanged and never calls storage', async () => {
    const refusal = new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });
    const { GET: list, POST: create } = await collectionRoute();
    const { GET: getDocument, PATCH } = await itemRoute();
    const { POST: retire } = await retireRoute();
    const { GET: getRevision } = await revisionRoute();
    const { HEAD: headDownload, GET: download } = await downloadRoute();
    const responses = await Promise.all([
      list(jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents`), params()),
      create(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents`, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: createBody,
        }),
        params()
      ),
      getDocument(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}`),
        params()
      ),
      PATCH(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}`, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: reviseBody,
        }),
        params()
      ),
      retire(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/retire`,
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
          `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}`
        ),
        params()
      ),
      download(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}/download`
        ),
        params()
      ),
    ]);
    for (const response of responses) expect(response).toBe(refusal);
    const headResponse = await headDownload(
      jsonRequest(
        `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}/download`,
        { method: 'HEAD' }
      ),
      params()
    );
    expect(headResponse.status).toBe(404);
    expect(headResponse.headers.get('cache-control')).toBe('private, no-store');
    for (const mock of [
      mockListKFactoryDocumentsForOwner,
      mockCreateKFactoryDocumentForOwner,
      mockGetKFactoryDocumentForOwner,
      mockReviseKFactoryDocumentForOwner,
      mockRetireKFactoryDocumentForOwner,
      mockReadKFactoryDocumentRevisionForOwner,
      mockDownloadKFactoryDocumentRevisionForOwner,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('lists documents with bounded query parsing and cursor error mapping', async () => {
    mockListKFactoryDocumentsForOwner.mockResolvedValue({
      status: 'ok',
      documents: [summary],
      nextCursor: null,
    });
    const { GET } = await collectionRoute();
    const ok = await GET(
      jsonRequest(
        `https://example.com/api/kfactory/tasks/${taskId}/documents?unitId=A&role=prd&status=all&limit=5&cursor=${revisionId}`
      ),
      params()
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ documents: [summary], nextCursor: null });
    expect(mockListKFactoryDocumentsForOwner).toHaveBeenCalledWith(ownerId, taskId, {
      unitId: 'A',
      role: 'prd',
      status: 'all',
      limit: 5,
      cursor: revisionId,
    });

    mockListKFactoryDocumentsForOwner.mockRejectedValueOnce(new KFactoryDocumentCursorError());
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents?cursor=not-a-uuid`),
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
          jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents${query}`),
          params()
        ),
        400,
        'invalid_request'
      );
    }

    mockListKFactoryDocumentsForOwner.mockResolvedValueOnce({ status: 'not_found' });
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents`),
        params()
      ),
      404,
      'not_found'
    );
    mockListKFactoryDocumentsForOwner.mockResolvedValueOnce({ status: 'invalid_request' });
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents`),
        params()
      ),
      400,
      'invalid_request'
    );
    mockListKFactoryDocumentsForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/documents`),
        params()
      ),
      503,
      'unavailable'
    );
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/kfactory/tasks/not-a-uuid/documents'), {
        params: Promise.resolve({ taskId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
  });

  it('creates documents with idempotency, bounds and result mapping', async () => {
    const { POST } = await collectionRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/documents`;
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST', body: createBody }), params()),
      400,
      'invalid_idempotency_key'
    );
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      actorUserId,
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
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      actorUserId,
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
      mockCreateKFactoryDocumentForOwner.mockResolvedValueOnce(entry.result);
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
    expect(mockCreateKFactoryDocumentForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      taskId,
      'create-key',
      {
        name: 'docs/prd.md',
        role: 'prd',
        mediaType: 'text/markdown',
        content: '# Private PRD\n',
      }
    );

    for (const [status, expectedStatus, expectedError] of [
      ['invalid_request', 400, 'invalid_request'],
      ['not_found', 404, 'not_found'],
      ['name_conflict', 409, 'name_conflict'],
      ['limit_reached', 409, 'limit_reached'],
      ['conflict', 409, 'idempotency_conflict'],
    ] as const) {
      mockCreateKFactoryDocumentForOwner.mockResolvedValueOnce({ status });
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
    mockCreateKFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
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
    const url = `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}`;
    mockGetKFactoryDocumentForOwner.mockResolvedValueOnce(documentRead);
    const read = await GET(jsonRequest(url), params());
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toEqual(documentRead);
    expect(mockGetKFactoryDocumentForOwner).toHaveBeenCalledWith(ownerId, taskId, documentId);
    mockGetKFactoryDocumentForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(jsonRequest(url), params()), 404, 'not_found');
    mockGetKFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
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
      mockReviseKFactoryDocumentForOwner.mockResolvedValueOnce(entry.result);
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
    expect(mockReviseKFactoryDocumentForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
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
      mockReviseKFactoryDocumentForOwner.mockResolvedValueOnce({ status });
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
    mockReviseKFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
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
    const url = `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/retire`;
    const retired = { ...summary, version: 2, retiredAt: updatedAt };
    mockRetireKFactoryDocumentForOwner.mockResolvedValueOnce({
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
    expect(mockRetireKFactoryDocumentForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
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
          `https://example.com/api/kfactory/tasks/not-a-uuid/documents/${documentId}/retire`,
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
      mockRetireKFactoryDocumentForOwner.mockResolvedValueOnce({ status });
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
    mockRetireKFactoryDocumentForOwner.mockRejectedValueOnce(new Error('down'));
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
    const revisionUrl = `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}`;
    mockReadKFactoryDocumentRevisionForOwner.mockResolvedValueOnce(revisionRead);
    const revisionResponse = await GET(jsonRequest(revisionUrl), params());
    expect(revisionResponse.status).toBe(200);
    await expect(revisionResponse.json()).resolves.toEqual(revisionRead);
    expect(mockReadKFactoryDocumentRevisionForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      documentId,
      revisionId
    );
    mockReadKFactoryDocumentRevisionForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(jsonRequest(revisionUrl), params()), 404, 'not_found');
    mockReadKFactoryDocumentRevisionForOwner.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(await GET(jsonRequest(revisionUrl), params()), 503, 'unavailable');

    const { HEAD, GET: download } = await downloadRoute();
    const downloadUrl = `${revisionUrl}/download`;
    mockDownloadKFactoryDocumentRevisionForOwner.mockResolvedValueOnce({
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

    mockDownloadKFactoryDocumentRevisionForOwner.mockClear();
    mockGetKFactoryDocumentRevisionDownloadMetadataForOwner.mockResolvedValueOnce({
      fileName: 'prd.md',
      mediaType: 'text/markdown',
    });
    const headed = await HEAD(jsonRequest(downloadUrl, { method: 'HEAD' }), params());
    expect(headed.status).toBe(200);
    expect(headed.headers.get('cache-control')).toBe('private, no-store');
    expect(headed.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(headed.headers.get('content-disposition')).toBe('attachment; filename="prd.md"');
    expect(headed.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(headed.text()).resolves.toBe('');
    expect(mockDownloadKFactoryDocumentRevisionForOwner).not.toHaveBeenCalled();
    expect(mockGetKFactoryDocumentRevisionDownloadMetadataForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      documentId,
      revisionId
    );

    mockDownloadKFactoryDocumentRevisionForOwner.mockResolvedValueOnce(null);
    const missing = await download(jsonRequest(downloadUrl), params());
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('private, no-store');
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
    mockGetKFactoryDocumentRevisionDownloadMetadataForOwner.mockResolvedValueOnce(null);
    const missingHead = await HEAD(jsonRequest(downloadUrl, { method: 'HEAD' }), params());
    expect(missingHead.status).toBe(404);
    expect(missingHead.headers.get('x-content-type-options')).toBe('nosniff');
    mockDownloadKFactoryDocumentRevisionForOwner.mockRejectedValueOnce(new Error('down'));
    const failed = await download(jsonRequest(downloadUrl), params());
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('private, no-store');
    expect(failed.headers.get('x-content-type-options')).toBe('nosniff');
    mockGetKFactoryDocumentRevisionDownloadMetadataForOwner.mockRejectedValueOnce(
      new Error('down')
    );
    const failedHead = await HEAD(jsonRequest(downloadUrl, { method: 'HEAD' }), params());
    expect(failedHead.status).toBe(503);
    expect(failedHead.headers.get('x-content-type-options')).toBe('nosniff');

    mockDownloadKFactoryDocumentRevisionForOwner.mockClear();
    mockGetKFactoryDocumentRevisionDownloadMetadataForOwner.mockClear();
    const invalid = await download(
      jsonRequest(
        `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/not-a-uuid/download`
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
        `https://example.com/api/kfactory/tasks/${taskId}/documents/not-a-uuid/revisions/${otherRevisionId}/download`,
        { method: 'HEAD' }
      ),
      { params: Promise.resolve({ taskId, documentId: 'not-a-uuid', revisionId: otherRevisionId }) }
    );
    expect(invalidHead.status).toBe(404);
    expect(invalidHead.headers.get('cache-control')).toBe('private, no-store');
    expect(invalidHead.headers.get('x-content-type-options')).toBe('nosniff');
    expect(mockDownloadKFactoryDocumentRevisionForOwner).not.toHaveBeenCalled();
    expect(mockGetKFactoryDocumentRevisionDownloadMetadataForOwner).not.toHaveBeenCalled();
  });

  it('only serves executable inline dispositions for images and accepts organization selectors', async () => {
    const { HEAD, GET: download } = await downloadRoute();
    const downloadUrl = `https://example.com/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}/download`;

    mockDownloadKFactoryDocumentRevisionForOwner.mockResolvedValueOnce({
      stream: new Response('<script>alert(1)</script>').body,
      fileName: 'page.html',
      mediaType: 'text/html',
    });
    const html = await download(jsonRequest(`${downloadUrl}?inline=1`), params());
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(html.headers.get('content-disposition')).toBe('attachment; filename="page.html"');

    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    mockDownloadKFactoryDocumentRevisionForOwner.mockResolvedValueOnce({
      stream: new Response(imageBytes).body,
      fileName: 'shot.png',
      mediaType: 'image/png',
    });
    const image = await download(jsonRequest(`${downloadUrl}?inline=1`), params());
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('content-disposition')).toBe('inline; filename="shot.png"');
    expect(Buffer.from(await image.arrayBuffer())).toEqual(imageBytes);

    mockGetKFactoryDocumentRevisionDownloadMetadataForOwner.mockResolvedValueOnce({
      fileName: 'page.html',
      mediaType: 'text/html',
    });
    const headed = await HEAD(jsonRequest(`${downloadUrl}?inline=1`, { method: 'HEAD' }), params());
    expect(headed.headers.get('content-disposition')).toBe('attachment; filename="page.html"');

    const organizationId = '0d3d9b2f-6e4e-4f6c-9c0d-6f8c3a8a8f11';
    mockGetKFactoryDocumentRevisionDownloadMetadataForOwner.mockResolvedValueOnce({
      fileName: 'shot.png',
      mediaType: 'image/png',
    });
    const orgHead = await HEAD(
      jsonRequest(`${downloadUrl}?inline=1&organizationId=${organizationId}`, { method: 'HEAD' }),
      params()
    );
    expect(orgHead.status).toBe(200);
    expect(orgHead.headers.get('content-disposition')).toBe('inline; filename="shot.png"');
    const admittedRequest = mockAdmitKFactoryApiRequest.mock.calls.at(-1)?.[0] as Request;
    expect(admittedRequest.headers.get('X-KiloCode-OrganizationId')).toBe(organizationId);

    const invalidOrg = await HEAD(
      jsonRequest(`${downloadUrl}?organizationId=bad`, { method: 'HEAD' }),
      params()
    );
    expect(invalidOrg.status).toBe(404);
    expect(mockAdmitKFactoryApiRequest).toHaveBeenCalledTimes(4);
  });
});
