import { FactoryJournalCursorError } from '@/lib/factory/journal';

const mockAdmitFactoryApiRequest = jest.fn();
const mockListFactoryTasksForOwner = jest.fn();
const mockGetFactoryTaskSummaryForOwner = jest.fn();
const mockGetFactoryTaskForOwner = jest.fn();
const mockCreateFactoryTaskForOwner = jest.fn();
const mockPreviewFactoryTaskForOwner = jest.fn();
const mockReviseFactoryTaskForOwner = jest.fn();
const mockReadFactoryTaskRevisionForOwner = jest.fn();
const mockReadFactoryTaskJournalForOwner = jest.fn();

jest.mock('@/lib/factory/api-access', () => ({
  admitFactoryApiRequest: mockAdmitFactoryApiRequest,
}));
jest.mock('@/lib/factory/runtime', () => ({
  listFactoryTasksForOwner: mockListFactoryTasksForOwner,
  getFactoryTaskSummaryForOwner: mockGetFactoryTaskSummaryForOwner,
  getFactoryTaskForOwner: mockGetFactoryTaskForOwner,
  createFactoryTaskForOwner: mockCreateFactoryTaskForOwner,
  previewFactoryTaskForOwner: mockPreviewFactoryTaskForOwner,
  reviseFactoryTaskForOwner: mockReviseFactoryTaskForOwner,
  readFactoryTaskRevisionForOwner: mockReadFactoryTaskRevisionForOwner,
  readFactoryTaskJournalForOwner: mockReadFactoryTaskJournalForOwner,
}));

const ownerId = 'github-owner';
const taskId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const otherId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const revisionId = 'f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a';
const configurationId = '8b82e2a1-4674-4258-abc8-3a21a75807ef';
const configurationRevisionId = '8b82e2a1-0c0a-4b78-b709-1d1afca32f7a';
const createdAt = '2026-12-22T00:00:00.000Z';
const updatedAt = '2026-12-22T00:01:00.000Z';
const summary = {
  id: taskId,
  version: 2,
  currentRevisionId: revisionId,
  configurationId,
  configurationRevisionId,
  machineVersion: 1,
  createdAt,
  updatedAt,
};
const task = {
  ...summary,
  revisions: [
    {
      id: revisionId,
      version: 2,
      configurationId,
      configurationRevisionId,
      machineVersion: 1,
      createdAt,
    },
  ],
  prompt: 'Private task prompt',
  milestones: [],
  units: [],
  graph: { roots: [], children: {}, prerequisites: {}, joins: [], ready: [], waiting: {} },
};
const createBody = {
  configurationId,
  configurationRevisionId,
  prompt: 'Private task prompt',
  units: [{ id: 'A', description: 'Private unit text' }],
};
const updateBody = {
  expectedVersion: 1,
  prompt: 'Updated prompt',
  units: [{ id: 'A', description: 'Updated unit text' }],
};
const previewBody = {
  taskId,
  currentVersion: 1,
  proposedVersion: 2,
  changed: true,
  changes: [{ kind: 'prompt', action: 'updated' }],
  graph: {
    roots: ['A'],
    children: { A: [] },
    prerequisites: { A: [] },
    joins: [],
    ready: ['A'],
    waiting: {},
  },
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

async function collectionRoute() {
  return import('@/app/api/factory/tasks/route');
}
async function itemRoute() {
  return import('@/app/api/factory/tasks/[taskId]/route');
}
async function previewRoute() {
  return import('@/app/api/factory/tasks/[taskId]/preview/route');
}
async function revisionRoute() {
  return import('@/app/api/factory/tasks/[taskId]/revisions/[revisionId]/route');
}
async function journalRoute() {
  return import('@/app/api/factory/tasks/[taskId]/journal/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

describe('Factory task routes', () => {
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

  it('rejects HEAD on every task route without admitting', async () => {
    const routes = [
      { head: (await collectionRoute()).HEAD, allow: 'GET, POST, OPTIONS' },
      { head: (await itemRoute()).HEAD, allow: 'GET, PATCH, OPTIONS' },
      { head: (await previewRoute()).HEAD, allow: 'POST, OPTIONS' },
      { head: (await revisionRoute()).HEAD, allow: 'GET, OPTIONS' },
      { head: (await journalRoute()).HEAD, allow: 'GET, OPTIONS' },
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
    const { GET, POST } = await collectionRoute();
    const { GET: getTask, PATCH } = await itemRoute();
    const { POST: preview } = await previewRoute();
    const { GET: getRevision } = await revisionRoute();
    const { GET: getJournal } = await journalRoute();
    const responses = await Promise.all([
      GET(jsonRequest('https://example.com/api/factory/tasks')),
      POST(
        jsonRequest('https://example.com/api/factory/tasks', {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: createBody,
        })
      ),
      getTask(jsonRequest(`https://example.com/api/factory/tasks/${taskId}`), {
        params: Promise.resolve({ taskId }),
      }),
      PATCH(
        jsonRequest(`https://example.com/api/factory/tasks/${taskId}`, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: updateBody,
        }),
        { params: Promise.resolve({ taskId }) }
      ),
      preview(
        jsonRequest(`https://example.com/api/factory/tasks/${taskId}/preview`, {
          method: 'POST',
          body: updateBody,
        }),
        { params: Promise.resolve({ taskId }) }
      ),
      getRevision(
        jsonRequest(`https://example.com/api/factory/tasks/${taskId}/revisions/${revisionId}`),
        { params: Promise.resolve({ taskId, revisionId }) }
      ),
      getJournal(jsonRequest(`https://example.com/api/factory/tasks/${taskId}/journal`), {
        params: Promise.resolve({ taskId }),
      }),
    ]);
    for (const response of responses) expect(response).toBe(refusal);
    for (const mock of [
      mockListFactoryTasksForOwner,
      mockGetFactoryTaskForOwner,
      mockCreateFactoryTaskForOwner,
      mockPreviewFactoryTaskForOwner,
      mockReviseFactoryTaskForOwner,
      mockReadFactoryTaskRevisionForOwner,
      mockReadFactoryTaskJournalForOwner,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('creates lists reads previews edits revises reads revisions and journals for the admitted owner', async () => {
    mockListFactoryTasksForOwner.mockResolvedValue([summary]);
    mockGetFactoryTaskForOwner.mockResolvedValue(task);
    mockCreateFactoryTaskForOwner.mockResolvedValue({ status: 'applied', response: summary });
    mockReviseFactoryTaskForOwner.mockResolvedValue({ status: 'applied', response: summary });
    mockPreviewFactoryTaskForOwner.mockResolvedValue({ status: 'preview', preview: previewBody });
    mockReadFactoryTaskRevisionForOwner.mockResolvedValue({
      id: revisionId,
      taskId,
      version: 2,
      configurationId,
      configurationRevisionId,
      machineVersion: 1,
      createdAt,
      prompt: 'Private task prompt',
      milestones: [],
      units: [],
      graph: task.graph,
    });
    mockGetFactoryTaskSummaryForOwner.mockResolvedValue(summary);
    mockReadFactoryTaskJournalForOwner.mockResolvedValue({ entries: [], nextCursor: null });

    const { GET, POST } = await collectionRoute();
    const list = await GET(jsonRequest(`https://example.com/api/factory/tasks?ownerId=${otherId}`));
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('private, no-store');
    await expect(list.json()).resolves.toEqual({ tasks: [summary] });
    expect(mockListFactoryTasksForOwner).toHaveBeenCalledWith(ownerId);

    const create = await POST(
      jsonRequest('https://example.com/api/factory/tasks', {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key' },
        body: createBody,
      })
    );
    expect(create.status).toBe(201);
    await expect(create.json()).resolves.toEqual(summary);
    expect(mockCreateFactoryTaskForOwner).toHaveBeenCalledWith(ownerId, 'create-key', createBody);

    mockCreateFactoryTaskForOwner.mockResolvedValue({ status: 'replayed', response: summary });
    const replay = await POST(
      jsonRequest('https://example.com/api/factory/tasks', {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key' },
        body: createBody,
      })
    );
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toEqual(summary);

    const { GET: getTask, PATCH } = await itemRoute();
    const item = await getTask(jsonRequest(`https://example.com/api/factory/tasks/${taskId}`), {
      params: Promise.resolve({ taskId }),
    });
    expect(item.status).toBe(200);
    await expect(item.json()).resolves.toEqual(task);
    expect(mockGetFactoryTaskForOwner).toHaveBeenCalledWith(ownerId, taskId);

    const patch = await PATCH(
      jsonRequest(`https://example.com/api/factory/tasks/${taskId}`, {
        method: 'PATCH',
        headers: { 'idempotency-key': 'edit-key' },
        body: updateBody,
      }),
      { params: Promise.resolve({ taskId }) }
    );
    expect(patch.status).toBe(200);
    await expect(patch.json()).resolves.toEqual(summary);
    expect(mockReviseFactoryTaskForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      'edit-key',
      updateBody
    );

    const { POST: preview } = await previewRoute();
    const previewResponse = await preview(
      jsonRequest(`https://example.com/api/factory/tasks/${taskId}/preview`, {
        method: 'POST',
        body: updateBody,
      }),
      { params: Promise.resolve({ taskId }) }
    );
    expect(previewResponse.status).toBe(200);
    await expect(previewResponse.json()).resolves.toEqual(previewBody);
    expect(mockPreviewFactoryTaskForOwner).toHaveBeenCalledWith(ownerId, taskId, updateBody);

    const { GET: getRevision } = await revisionRoute();
    const revision = await getRevision(
      jsonRequest(`https://example.com/api/factory/tasks/${taskId}/revisions/${revisionId}`),
      { params: Promise.resolve({ taskId, revisionId }) }
    );
    expect(revision.status).toBe(200);
    await expect(revision.json()).resolves.toMatchObject({ id: revisionId, taskId });
    expect(mockReadFactoryTaskRevisionForOwner).toHaveBeenCalledWith(ownerId, taskId, revisionId);

    const { GET: getJournal } = await journalRoute();
    const journal = await getJournal(
      jsonRequest(`https://example.com/api/factory/tasks/${taskId}/journal?limit=10`),
      { params: Promise.resolve({ taskId }) }
    );
    expect(journal.status).toBe(200);
    await expect(journal.json()).resolves.toEqual({ entries: [], nextCursor: null });
    expect(mockGetFactoryTaskSummaryForOwner).toHaveBeenCalledWith(ownerId, taskId);
    expect(mockReadFactoryTaskJournalForOwner).toHaveBeenCalledWith(ownerId, taskId, {
      limit: 10,
    });
  });

  it('refuses browser-session task writes and previews without origin or JSON proof', async () => {
    mockAdmitFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      credential: 'browser',
    });
    const { POST } = await collectionRoute();
    const { PATCH } = await itemRoute();
    const { POST: preview } = await previewRoute();
    const url = 'https://example.com/api/factory/tasks';
    const crossOrigin = await POST(
      jsonRequest(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key', origin: 'https://evil.example' },
        body: createBody,
      })
    );
    await expectErrorResponse(crossOrigin, 403, 'cross_origin_request');
    const wrongType = await POST(
      new Request(url, {
        method: 'POST',
        headers: {
          'idempotency-key': 'create-key',
          origin: 'http://localhost:3000',
          'content-type': 'text/plain',
        },
        body: JSON.stringify(createBody),
      })
    );
    await expectErrorResponse(wrongType, 415, 'unsupported_media_type');
    const previewCrossOrigin = await preview(
      new Request(`${url}/${taskId}/preview`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify(updateBody),
      }),
      { params: Promise.resolve({ taskId }) }
    );
    await expectErrorResponse(previewCrossOrigin, 403, 'cross_origin_request');
    const patchCrossOrigin = await PATCH(
      new Request(`${url}/${taskId}`, {
        method: 'PATCH',
        headers: {
          origin: 'https://evil.example',
          'content-type': 'application/json',
          'idempotency-key': 'edit-key',
        },
        body: JSON.stringify(updateBody),
      }),
      { params: Promise.resolve({ taskId }) }
    );
    await expectErrorResponse(patchCrossOrigin, 403, 'cross_origin_request');
    expect(mockCreateFactoryTaskForOwner).not.toHaveBeenCalled();
    expect(mockPreviewFactoryTaskForOwner).not.toHaveBeenCalled();
    expect(mockReviseFactoryTaskForOwner).not.toHaveBeenCalled();
  });

  it('validates keys bodies payload limits and IDs before storage', async () => {
    const { POST } = await collectionRoute();
    const { GET: getTask, PATCH } = await itemRoute();
    const { POST: preview } = await previewRoute();
    const { GET: getRevision } = await revisionRoute();
    const { GET: getJournal } = await journalRoute();
    const url = 'https://example.com/api/factory/tasks';
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST', body: createBody })),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'has space' },
          body: createBody,
        })
      ),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, { method: 'POST', headers: { 'idempotency-key': 'create-key' } })
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: { unexpected: true },
        })
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          rawBody: '{',
        })
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        new Request(url, {
          method: 'POST',
          headers: {
            'idempotency-key': 'create-key',
            'content-length': String(2 * 1024 * 1024 + 1),
          },
        })
      ),
      413,
      'payload_too_large'
    );
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
        controller.close();
      },
    });
    await expectErrorResponse(
      await POST(
        new Request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key', 'content-type': 'application/json' },
          body: oversized,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' })
      ),
      413,
      'payload_too_large'
    );
    await expectErrorResponse(
      await PATCH(
        jsonRequest(`${url}/${taskId}`, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: { expectedVersion: 1 },
        }),
        { params: Promise.resolve({ taskId }) }
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await PATCH(
        jsonRequest(`${url}/${taskId}`, {
          method: 'PATCH',
          body: updateBody,
        }),
        { params: Promise.resolve({ taskId }) }
      ),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await PATCH(
        new Request(`${url}/${taskId}`, {
          method: 'PATCH',
          headers: {
            'idempotency-key': 'edit-key',
            'content-length': String(2 * 1024 * 1024 + 1),
          },
        }),
        { params: Promise.resolve({ taskId }) }
      ),
      413,
      'payload_too_large'
    );
    await expectErrorResponse(
      await preview(
        jsonRequest(`${url}/${taskId}/preview`, { method: 'POST', body: { expectedVersion: 1 } }),
        { params: Promise.resolve({ taskId }) }
      ),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await preview(
        new Request(`${url}/${taskId}/preview`, {
          method: 'POST',
          headers: { 'content-length': String(2 * 1024 * 1024 + 1) },
        }),
        { params: Promise.resolve({ taskId }) }
      ),
      413,
      'payload_too_large'
    );
    for (const response of [
      await getTask(jsonRequest(`${url}/not-a-uuid`), {
        params: Promise.resolve({ taskId: 'not-a-uuid' }),
      }),
      await PATCH(
        jsonRequest(`${url}/not-a-uuid`, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: updateBody,
        }),
        { params: Promise.resolve({ taskId: 'not-a-uuid' }) }
      ),
      await preview(
        jsonRequest(`${url}/not-a-uuid/preview`, { method: 'POST', body: updateBody }),
        { params: Promise.resolve({ taskId: 'not-a-uuid' }) }
      ),
      await getRevision(jsonRequest(`${url}/not-a-uuid/revisions/${revisionId}`), {
        params: Promise.resolve({ taskId: 'not-a-uuid', revisionId }),
      }),
      await getRevision(jsonRequest(`${url}/${taskId}/revisions/not-a-uuid`), {
        params: Promise.resolve({ taskId, revisionId: 'not-a-uuid' }),
      }),
      await getJournal(jsonRequest(`${url}/not-a-uuid/journal`), {
        params: Promise.resolve({ taskId: 'not-a-uuid' }),
      }),
    ]) {
      await expectErrorResponse(response, 404, 'not_found');
    }
    for (const mock of [
      mockCreateFactoryTaskForOwner,
      mockReviseFactoryTaskForOwner,
      mockPreviewFactoryTaskForOwner,
      mockReadFactoryTaskRevisionForOwner,
      mockReadFactoryTaskJournalForOwner,
      mockGetFactoryTaskForOwner,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('maps domain failures to fixed errors without leaking details', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { GET, POST } = await collectionRoute();
    const { GET: getTask, PATCH } = await itemRoute();
    const { POST: preview } = await previewRoute();
    const { GET: getRevision } = await revisionRoute();
    const { GET: getJournal } = await journalRoute();
    const url = 'https://example.com/api/factory/tasks';

    mockListFactoryTasksForOwner.mockRejectedValue(new Error('postgres://secret-host/db'));
    await expectErrorResponse(await GET(jsonRequest(url)), 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('Factory tasks read unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');

    mockGetFactoryTaskForOwner.mockResolvedValue(null);
    await expectErrorResponse(
      await getTask(jsonRequest(`${url}/${taskId}`), {
        params: Promise.resolve({ taskId }),
      }),
      404,
      'not_found'
    );
    mockGetFactoryTaskForOwner.mockRejectedValue(new Error('secret'));
    await expectErrorResponse(
      await getTask(jsonRequest(`${url}/${taskId}`), {
        params: Promise.resolve({ taskId }),
      }),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('Factory task read unavailable');

    for (const result of [{ status: 'invalid_request' }, { status: 'conflict' }] as const) {
      mockCreateFactoryTaskForOwner.mockResolvedValue(result);
      const response = await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: createBody,
        })
      );
      if (result.status === 'invalid_request')
        await expectErrorResponse(response, 400, 'invalid_request');
      else await expectErrorResponse(response, 409, 'idempotency_conflict');
    }
    mockCreateFactoryTaskForOwner.mockRejectedValue(new Error('secret blob URL'));
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
          body: createBody,
        })
      ),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('Factory task write unavailable');

    for (const [result, status, error] of [
      [{ status: 'invalid_request' }, 400, 'invalid_request'],
      [{ status: 'not_found' }, 404, 'not_found'],
      [{ status: 'stale_version' }, 409, 'stale_version'],
      [{ status: 'conflict' }, 409, 'idempotency_conflict'],
    ] as const) {
      mockReviseFactoryTaskForOwner.mockResolvedValue(result);
      await expectErrorResponse(
        await PATCH(
          jsonRequest(`${url}/${taskId}`, {
            method: 'PATCH',
            headers: { 'idempotency-key': 'edit-key' },
            body: updateBody,
          }),
          { params: Promise.resolve({ taskId }) }
        ),
        status,
        error
      );
    }
    mockReviseFactoryTaskForOwner.mockRejectedValue(new Error('secret'));
    await expectErrorResponse(
      await PATCH(
        jsonRequest(`${url}/${taskId}`, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: updateBody,
        }),
        { params: Promise.resolve({ taskId }) }
      ),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('Factory task write unavailable');

    for (const [result, status, error] of [
      [{ status: 'invalid_request' }, 400, 'invalid_request'],
      [{ status: 'not_found' }, 404, 'not_found'],
      [{ status: 'stale_version' }, 409, 'stale_version'],
    ] as const) {
      mockPreviewFactoryTaskForOwner.mockResolvedValue(result);
      await expectErrorResponse(
        await preview(
          jsonRequest(`${url}/${taskId}/preview`, { method: 'POST', body: updateBody }),
          { params: Promise.resolve({ taskId }) }
        ),
        status,
        error
      );
    }
    mockPreviewFactoryTaskForOwner.mockRejectedValue(new Error('secret'));
    await expectErrorResponse(
      await preview(jsonRequest(`${url}/${taskId}/preview`, { method: 'POST', body: updateBody }), {
        params: Promise.resolve({ taskId }),
      }),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('Factory task preview unavailable');

    mockReadFactoryTaskRevisionForOwner.mockResolvedValue(null);
    await expectErrorResponse(
      await getRevision(jsonRequest(`${url}/${taskId}/revisions/${revisionId}`), {
        params: Promise.resolve({ taskId, revisionId }),
      }),
      404,
      'not_found'
    );
    mockReadFactoryTaskRevisionForOwner.mockRejectedValue(new Error('secret'));
    await expectErrorResponse(
      await getRevision(jsonRequest(`${url}/${taskId}/revisions/${revisionId}`), {
        params: Promise.resolve({ taskId, revisionId }),
      }),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('Factory task revision read unavailable');

    mockGetFactoryTaskSummaryForOwner.mockResolvedValue(null);
    await expectErrorResponse(
      await getJournal(jsonRequest(`${url}/${taskId}/journal`), {
        params: Promise.resolve({ taskId }),
      }),
      404,
      'not_found'
    );
    mockGetFactoryTaskSummaryForOwner.mockResolvedValue(summary);
    await expectErrorResponse(
      await getJournal(jsonRequest(`${url}/${taskId}/journal?limit=0`), {
        params: Promise.resolve({ taskId }),
      }),
      400,
      'invalid_request'
    );
    mockReadFactoryTaskJournalForOwner.mockRejectedValue(new FactoryJournalCursorError());
    await expectErrorResponse(
      await getJournal(jsonRequest(`${url}/${taskId}/journal?cursor=bad`), {
        params: Promise.resolve({ taskId }),
      }),
      400,
      'invalid_cursor'
    );
    mockReadFactoryTaskJournalForOwner.mockRejectedValue(new Error('secret'));
    await expectErrorResponse(
      await getJournal(jsonRequest(`${url}/${taskId}/journal`), {
        params: Promise.resolve({ taskId }),
      }),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('Factory task journal read unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});
