import { KFactoryJournalCursorError } from '@/lib/kfactory/journal';
import { prdDrivenWorkflow, quickFixWorkflow } from '@/lib/kfactory/workflows.fixture';

const mockAdmitKFactoryApiRequest = jest.fn();
const mockListKFactoryConfigurationsForOwner = jest.fn();
const mockCreateKFactoryConfigurationForOwner = jest.fn();
const mockGetKFactoryConfigurationForOwner = jest.fn();
const mockReviseKFactoryConfigurationForOwner = jest.fn();
const mockReadKFactoryConfigurationRevisionForOwner = jest.fn();
const mockReadKFactoryConfigurationJournalForOwner = jest.fn();

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: mockAdmitKFactoryApiRequest,
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  listKFactoryConfigurationsForOwner: mockListKFactoryConfigurationsForOwner,
  createKFactoryConfigurationForOwner: mockCreateKFactoryConfigurationForOwner,
  getKFactoryConfigurationForOwner: mockGetKFactoryConfigurationForOwner,
  reviseKFactoryConfigurationForOwner: mockReviseKFactoryConfigurationForOwner,
  readKFactoryConfigurationRevisionForOwner: mockReadKFactoryConfigurationRevisionForOwner,
  readKFactoryConfigurationJournalForOwner: mockReadKFactoryConfigurationJournalForOwner,
}));

const ownerId = 'github-owner';
const actorUserId = 'github-actor';
const configurationId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const revisionId = 'f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a';
const otherId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const createdAt = '2026-12-22T00:00:00.000Z';
const updatedAt = '2026-12-22T00:01:00.000Z';
const summary = {
  id: configurationId,
  version: 2,
  currentRevisionId: revisionId,
  createdAt,
  updatedAt,
};
const revision = {
  id: revisionId,
  configurationId,
  version: 2,
  createdAt,
  prompt: 'Private prompt text',
  skills: [{ name: 'planning', text: 'Private skill text' }],
  workflow: quickFixWorkflow,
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
  return import('@/app/api/kfactory/configurations/route');
}

async function itemRoute() {
  return import('@/app/api/kfactory/configurations/[configurationId]/route');
}

async function revisionRoute() {
  return import('@/app/api/kfactory/configurations/[configurationId]/revisions/[revisionId]/route');
}

async function journalRoute() {
  return import('@/app/api/kfactory/configurations/[configurationId]/journal/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

function loggedRecord(consoleError: jest.SpiedFunction<typeof console.error>) {
  expect(consoleError).toHaveBeenCalledTimes(1);
  const raw = consoleError.mock.calls[0]?.[0];
  expect(typeof raw).toBe('string');
  return { raw: raw as string, record: JSON.parse(raw as string) as Record<string, unknown> };
}

describe('KFactory configuration routes', () => {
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

  it('rejects HEAD on every configuration route without admitting', async () => {
    const routes = [
      { head: (await collectionRoute()).HEAD, allow: 'GET, POST, OPTIONS' },
      { head: (await itemRoute()).HEAD, allow: 'GET, PATCH, OPTIONS' },
      { head: (await revisionRoute()).HEAD, allow: 'GET, OPTIONS' },
      { head: (await journalRoute()).HEAD, allow: 'GET, OPTIONS' },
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
    const { GET, POST } = await collectionRoute();
    await expect(GET(jsonRequest(`https://example.com/api/kfactory/configurations`))).resolves.toBe(
      refusal
    );
    await expect(
      POST(
        jsonRequest(`https://example.com/api/kfactory/configurations`, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
        })
      )
    ).resolves.toBe(refusal);
    expect(mockListKFactoryConfigurationsForOwner).not.toHaveBeenCalled();
    expect(mockCreateKFactoryConfigurationForOwner).not.toHaveBeenCalled();
  });

  it('lists only the admitted owner configurations with private no-store JSON', async () => {
    mockListKFactoryConfigurationsForOwner.mockResolvedValue([summary]);
    const { GET } = await collectionRoute();
    const response = await GET(
      jsonRequest(`https://example.com/api/kfactory/configurations?ownerId=${otherId}`)
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(response.json()).resolves.toEqual({ configurations: [summary] });
    expect(mockListKFactoryConfigurationsForOwner).toHaveBeenCalledWith(ownerId);
  });

  it('emits bounded attribution on list failure without leaking details', async () => {
    const rawDetail = 'private-storage-detail-value';
    mockListKFactoryConfigurationsForOwner.mockRejectedValue(
      Object.assign(new Error(rawDetail), { code: 'E_REDIS_DOWN' })
    );
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { GET } = await collectionRoute();
    const response = await GET(jsonRequest(`https://example.com/api/kfactory/configurations`));
    await expectErrorResponse(response, 503, 'unavailable');
    const { raw, record } = loggedRecord(errorLog);
    expect(record).toEqual({
      event: 'kfactory.configurations.unavailable',
      route: '/api/kfactory/configurations',
      operation: 'list_configurations',
      errorName: 'Error',
      errorCode: 'E_REDIS_DOWN',
    });
    expect(Object.keys(record).sort()).toEqual([
      'errorCode',
      'errorName',
      'event',
      'operation',
      'route',
    ]);
    expect(raw).not.toContain(rawDetail);
  });

  it('validates create keys bodies and payload limits before storage', async () => {
    const { POST } = await collectionRoute();
    const url = 'https://example.com/api/kfactory/configurations';
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST' })),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST', headers: { 'idempotency-key': 'has space' } })),
      400,
      'invalid_idempotency_key'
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
          headers: { 'idempotency-key': 'create-key' },
          body: oversized,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' })
      ),
      413,
      'payload_too_large'
    );
    expect(mockCreateKFactoryConfigurationForOwner).not.toHaveBeenCalled();
  });

  it('treats an empty chunked POST body as optional while rejecting malformed bodies', async () => {
    const { POST } = await collectionRoute();
    const url = 'https://example.com/api/kfactory/configurations';
    mockCreateKFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: summary,
    });
    const emptyBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const created = await POST(
      new Request(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key' },
        body: emptyBody,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' })
    );
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toEqual(summary);
  });

  it('requires app-origin and JSON content-type proof for browser-session writes', async () => {
    mockAdmitKFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'browser',
    });
    const collection = await collectionRoute();
    const item = await itemRoute();
    const url = 'https://example.com/api/kfactory/configurations';
    const itemUrl = `${url}/${configurationId}`;
    const itemParams = { params: Promise.resolve({ configurationId }) };

    const foreign = await collection.POST(
      jsonRequest(url, {
        method: 'POST',
        headers: {
          'idempotency-key': 'create-key',
          origin: 'https://evil.example',
        },
      })
    );
    await expectErrorResponse(foreign, 403, 'cross_origin_request');
    const missingOrigin = await collection.POST(
      jsonRequest(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key' },
      })
    );
    await expectErrorResponse(missingOrigin, 403, 'cross_origin_request');
    const wrongType = await collection.POST(
      jsonRequest(url, {
        method: 'POST',
        headers: {
          'idempotency-key': 'create-key',
          origin: 'http://localhost:3000',
          'content-type': 'text/plain',
        },
        rawBody: '{}',
      })
    );
    await expectErrorResponse(wrongType, 415, 'unsupported_media_type');
    expect(mockCreateKFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockCreateKFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: summary,
    });
    const allowed = await collection.POST(
      jsonRequest(url, {
        method: 'POST',
        headers: {
          'idempotency-key': 'create-key',
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: {},
      })
    );
    expect(allowed.status).toBe(201);

    mockCreateKFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: summary,
    });
    const fetchMetadataAllowed = await collection.POST(
      jsonRequest(url, {
        method: 'POST',
        headers: {
          'idempotency-key': 'create-key',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: {},
      })
    );
    expect(fetchMetadataAllowed.status).toBe(201);

    const patchForeign = await item.PATCH(
      jsonRequest(itemUrl, {
        method: 'PATCH',
        headers: {
          'idempotency-key': 'edit-key',
          origin: 'https://evil.example',
        },
        body: { expectedVersion: 1, prompt: 'x' },
      }),
      itemParams
    );
    await expectErrorResponse(patchForeign, 403, 'cross_origin_request');
    const patchWrongType = await item.PATCH(
      jsonRequest(itemUrl, {
        method: 'PATCH',
        headers: {
          'idempotency-key': 'edit-key',
          origin: 'http://localhost:3000',
          'content-type': 'text/plain',
        },
        rawBody: JSON.stringify({ expectedVersion: 1, prompt: 'x' }),
      }),
      itemParams
    );
    await expectErrorResponse(patchWrongType, 415, 'unsupported_media_type');
    expect(mockReviseKFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockReviseKFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: summary,
    });
    const patchAllowed = await item.PATCH(
      jsonRequest(itemUrl, {
        method: 'PATCH',
        headers: {
          'idempotency-key': 'edit-key',
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: { expectedVersion: 1, prompt: 'x' },
      }),
      itemParams
    );
    expect(patchAllowed.status).toBe(200);
  });

  it('creates and replays configurations with applied and replayed statuses', async () => {
    const { POST } = await collectionRoute();
    const url = 'https://example.com/api/kfactory/configurations';
    mockCreateKFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: summary,
    });
    const created = await POST(
      jsonRequest(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key' },
        body: {},
      })
    );
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toEqual(summary);
    expect(mockCreateKFactoryConfigurationForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      'create-key',
      {}
    );

    mockCreateKFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'replayed',
      response: summary,
    });
    const replayed = await POST(
      new Request(url, { method: 'POST', headers: { 'idempotency-key': 'create-key' } })
    );
    expect(replayed.status).toBe(200);
    await expect(replayed.json()).resolves.toEqual(summary);

    mockCreateKFactoryConfigurationForOwner.mockResolvedValueOnce({ status: 'conflict' });
    await expectErrorResponse(
      await POST(
        jsonRequest(url, { method: 'POST', headers: { 'idempotency-key': 'create-key' } })
      ),
      409,
      'idempotency_conflict'
    );
  });

  it('validates workflow defaults on create and edit before storage', async () => {
    const { POST } = await collectionRoute();
    const url = 'https://example.com/api/kfactory/configurations';
    mockCreateKFactoryConfigurationForOwner.mockResolvedValue({
      status: 'applied',
      response: summary,
    });
    const created = await POST(
      jsonRequest(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'workflow-create-key' },
        body: { workflow: quickFixWorkflow },
      })
    );
    expect(created.status).toBe(201);
    expect(mockCreateKFactoryConfigurationForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      'workflow-create-key',
      { workflow: quickFixWorkflow }
    );

    for (const workflow of [
      { ...quickFixWorkflow, schemaVersion: 2 },
      { ...quickFixWorkflow, permissions: { admin: true } },
      { ...quickFixWorkflow, safetyOverrides: { requireApproval: false } },
      {
        ...quickFixWorkflow,
        taskMachine: { ...quickFixWorkflow.taskMachine, command: 'echo owned' },
      },
    ]) {
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'workflow-create-key' },
            body: { workflow },
          })
        ),
        400,
        'invalid_request'
      );
    }

    const { PATCH } = await itemRoute();
    const editUrl = `https://example.com/api/kfactory/configurations/${configurationId}`;
    const params = { params: Promise.resolve({ configurationId }) };
    mockReviseKFactoryConfigurationForOwner.mockResolvedValue({
      status: 'applied',
      response: summary,
    });
    const edited = await PATCH(
      jsonRequest(editUrl, {
        method: 'PATCH',
        headers: { 'idempotency-key': 'workflow-edit-key' },
        body: { expectedVersion: 1, workflow: prdDrivenWorkflow },
      }),
      params
    );
    expect(edited.status).toBe(200);
    expect(mockReviseKFactoryConfigurationForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      configurationId,
      {
        idempotencyKey: 'workflow-edit-key',
        expectedVersion: 1,
        workflow: prdDrivenWorkflow,
      }
    );

    const cleared = await PATCH(
      jsonRequest(editUrl, {
        method: 'PATCH',
        headers: { 'idempotency-key': 'workflow-clear-key' },
        body: { expectedVersion: 1, workflow: null },
      }),
      params
    );
    expect(cleared.status).toBe(200);
    expect(mockReviseKFactoryConfigurationForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      configurationId,
      {
        idempotencyKey: 'workflow-clear-key',
        expectedVersion: 1,
        workflow: null,
      }
    );

    await expectErrorResponse(
      await PATCH(
        jsonRequest(editUrl, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'workflow-edit-key' },
          body: {
            expectedVersion: 1,
            workflow: { ...prdDrivenWorkflow, permissions: ['all'] },
          },
        }),
        params
      ),
      400,
      'invalid_request'
    );
  });

  it('maps create storage failures to 503 with bounded cause-code attribution', async () => {
    const rawDetail = 'private-blob-url-detail';
    mockCreateKFactoryConfigurationForOwner.mockRejectedValue(
      Object.assign(new Error(rawDetail), { cause: { code: 'E_BLOB_DOWN' } })
    );
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { POST } = await collectionRoute();
    const response = await POST(
      jsonRequest('https://example.com/api/kfactory/configurations', {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key' },
      })
    );
    await expectErrorResponse(response, 503, 'unavailable');
    const { raw, record } = loggedRecord(errorLog);
    expect(record).toEqual({
      event: 'kfactory.configurations.unavailable',
      route: '/api/kfactory/configurations',
      operation: 'create_configuration',
      errorName: 'Error',
      errorCode: 'E_BLOB_DOWN',
    });
    expect(raw).not.toContain(rawDetail);
  });

  it('bounds error names and codes and normalizes non-Error throws', async () => {
    const rawDetail = 'sensitive-unbounded-value';
    mockListKFactoryConfigurationsForOwner.mockRejectedValueOnce(
      Object.assign(new Error(rawDetail), { name: rawDetail, code: rawDetail })
    );
    mockListKFactoryConfigurationsForOwner.mockRejectedValueOnce(rawDetail);
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { GET } = await collectionRoute();
    const url = 'https://example.com/api/kfactory/configurations';

    await expectErrorResponse(await GET(jsonRequest(url)), 503, 'unavailable');
    let logged = loggedRecord(errorLog);
    expect(logged.record).toEqual({
      event: 'kfactory.configurations.unavailable',
      route: '/api/kfactory/configurations',
      operation: 'list_configurations',
      errorName: 'Error',
      errorCode: null,
    });
    expect(logged.raw).not.toContain(rawDetail);

    errorLog.mockClear();
    await expectErrorResponse(await GET(jsonRequest(url)), 503, 'unavailable');
    logged = loggedRecord(errorLog);
    expect(logged.record).toEqual({
      event: 'kfactory.configurations.unavailable',
      route: '/api/kfactory/configurations',
      operation: 'list_configurations',
      errorName: 'UnknownError',
      errorCode: null,
    });
    expect(logged.raw).not.toContain(rawDetail);
  });

  it('reads one configuration for the admitted owner and hides missing or invalid IDs', async () => {
    const { GET } = await itemRoute();
    mockGetKFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    const found = await GET(
      jsonRequest(`https://example.com/api/kfactory/configurations/${configurationId}`),
      { params: Promise.resolve({ configurationId }) }
    );
    expect(found.status).toBe(200);
    await expect(found.json()).resolves.toEqual(summary);
    expect(mockGetKFactoryConfigurationForOwner).toHaveBeenCalledWith(ownerId, configurationId);

    mockGetKFactoryConfigurationForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await GET(jsonRequest(`https://example.com/api/kfactory/configurations/${otherId}`), {
        params: Promise.resolve({ configurationId: otherId }),
      }),
      404,
      'not_found'
    );
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/kfactory/configurations/not-a-uuid'), {
        params: Promise.resolve({ configurationId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
    expect(mockGetKFactoryConfigurationForOwner).toHaveBeenCalledTimes(2);
  });

  it('validates and maps version-guarded configuration edits', async () => {
    const { PATCH } = await itemRoute();
    const url = `https://example.com/api/kfactory/configurations/${configurationId}`;
    const params = { params: Promise.resolve({ configurationId }) };
    await expectErrorResponse(
      await PATCH(
        jsonRequest('https://example.com/api/kfactory/configurations/not-a-uuid', {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: { expectedVersion: 1, prompt: 'updated' },
        }),
        { params: Promise.resolve({ configurationId: 'not-a-uuid' }) }
      ),
      404,
      'not_found'
    );
    await expectErrorResponse(
      await PATCH(
        jsonRequest(url, { method: 'PATCH', body: { expectedVersion: 1, prompt: 'x' } }),
        params
      ),
      400,
      'invalid_idempotency_key'
    );
    const invalidBodies = [
      {},
      { expectedVersion: 1 },
      { expectedVersion: 1, prompt: 'x', extra: true },
      {
        expectedVersion: 1,
        skills: [
          { name: 'dup', text: 'a' },
          { name: 'dup', text: 'b' },
        ],
      },
      { expectedVersion: 1, prompt: 'x'.repeat(100_001) },
    ];
    for (const body of invalidBodies) {
      await expectErrorResponse(
        await PATCH(
          jsonRequest(url, {
            method: 'PATCH',
            headers: { 'idempotency-key': 'edit-key' },
            body,
          }),
          params
        ),
        400,
        'invalid_request'
      );
    }
    expect(mockReviseKFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockReviseKFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: summary,
    });
    const edited = await PATCH(
      jsonRequest(url, {
        method: 'PATCH',
        headers: { 'idempotency-key': 'edit-key' },
        body: {
          expectedVersion: 1,
          prompt: 'Updated prompt',
          skills: [{ name: 'planning', text: 'Updated skill' }],
        },
      }),
      params
    );
    expect(edited.status).toBe(200);
    await expect(edited.json()).resolves.toEqual(summary);
    expect(mockReviseKFactoryConfigurationForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      configurationId,
      {
        idempotencyKey: 'edit-key',
        expectedVersion: 1,
        prompt: 'Updated prompt',
        skills: [{ name: 'planning', text: 'Updated skill' }],
      }
    );

    for (const [result, status, error] of [
      [{ status: 'replayed', response: summary }, 200, null],
      [{ status: 'not_found' }, 404, 'not_found'],
      [{ status: 'stale_version' }, 409, 'stale_version'],
      [{ status: 'conflict' }, 409, 'idempotency_conflict'],
    ] as const) {
      mockReviseKFactoryConfigurationForOwner.mockResolvedValueOnce(result);
      const response = await PATCH(
        jsonRequest(url, {
          method: 'PATCH',
          headers: { 'idempotency-key': 'edit-key' },
          body: { expectedVersion: 1, prompt: 'x' },
        }),
        params
      );
      if (error === null) {
        expect(response.status).toBe(status);
      } else {
        await expectErrorResponse(response, status, error);
      }
    }
  });

  it('maps edit storage failures to 503 without leaking details', async () => {
    mockReviseKFactoryConfigurationForOwner.mockRejectedValue(new Error('secret provider url'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { PATCH } = await itemRoute();
    const response = await PATCH(
      jsonRequest(`https://example.com/api/kfactory/configurations/${configurationId}`, {
        method: 'PATCH',
        headers: { 'idempotency-key': 'edit-key' },
        body: { expectedVersion: 1, prompt: 'x' },
      }),
      { params: Promise.resolve({ configurationId }) }
    );
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('KFactory configuration write unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('reads immutable revisions only for the admitted owner and configuration', async () => {
    const { GET } = await revisionRoute();
    const params = { params: Promise.resolve({ configurationId, revisionId }) };
    mockReadKFactoryConfigurationRevisionForOwner.mockResolvedValueOnce({
      ...revision,
      prompt: 'private prompt text',
    });
    const response = await GET(
      jsonRequest(
        `https://example.com/api/kfactory/configurations/${configurationId}/revisions/${revisionId}`
      ),
      params
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual({
      ...revision,
      prompt: 'private prompt text',
    });
    expect(mockReadKFactoryConfigurationRevisionForOwner).toHaveBeenCalledWith(
      ownerId,
      configurationId,
      revisionId
    );

    mockReadKFactoryConfigurationRevisionForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com'), params),
      404,
      'not_found'
    );
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com'), {
        params: Promise.resolve({ configurationId, revisionId: 'bad-id' }),
      }),
      404,
      'not_found'
    );
    expect(mockReadKFactoryConfigurationRevisionForOwner).toHaveBeenCalledTimes(2);
  });

  it('returns 503 for revision storage failures with a fixed warning', async () => {
    mockReadKFactoryConfigurationRevisionForOwner.mockRejectedValue(new Error('secret blob key'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { GET } = await revisionRoute();
    const response = await GET(jsonRequest('https://example.com'), {
      params: Promise.resolve({ configurationId, revisionId }),
    });
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('KFactory configuration revision read unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('reads owner and configuration scoped journal pages with cursor validation', async () => {
    const { GET } = await journalRoute();
    const baseUrl = `https://example.com/api/kfactory/configurations/${configurationId}/journal`;
    const params = { params: Promise.resolve({ configurationId }) };

    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/kfactory/configurations/not-a-uuid/journal'), {
        params: Promise.resolve({ configurationId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
    for (const limit of ['0', '101', 'abc', '1.5']) {
      await expectErrorResponse(
        await GET(jsonRequest(`${baseUrl}?limit=${limit}`), params),
        400,
        'invalid_request'
      );
    }
    expect(mockGetKFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockGetKFactoryConfigurationForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(jsonRequest(baseUrl), params), 404, 'not_found');
    expect(mockReadKFactoryConfigurationJournalForOwner).not.toHaveBeenCalled();

    mockGetKFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    mockReadKFactoryConfigurationJournalForOwner.mockRejectedValueOnce(
      new KFactoryJournalCursorError()
    );
    await expectErrorResponse(
      await GET(jsonRequest(`${baseUrl}?cursor=${otherId}`), params),
      400,
      'invalid_cursor'
    );

    mockGetKFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    const page = { entries: [], nextCursor: null };
    mockReadKFactoryConfigurationJournalForOwner.mockResolvedValueOnce(page);
    const response = await GET(
      jsonRequest(`${baseUrl}?limit=5&cursor=${revisionId}&ownerId=${otherId}`),
      params
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(page);
    expect(mockReadKFactoryConfigurationJournalForOwner).toHaveBeenCalledWith(
      ownerId,
      configurationId,
      { limit: 5, cursor: revisionId }
    );
  });

  it('returns 503 for journal failures with a fixed warning', async () => {
    mockGetKFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    mockReadKFactoryConfigurationJournalForOwner.mockRejectedValue(new Error('secret db detail'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { GET } = await journalRoute();
    const response = await GET(
      jsonRequest(`https://example.com/api/kfactory/configurations/${configurationId}/journal`),
      { params: Promise.resolve({ configurationId }) }
    );
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('KFactory configuration journal read unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});

export {};
