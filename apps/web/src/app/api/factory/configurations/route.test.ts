import { FactoryJournalCursorError } from '@/lib/factory/journal';
import { prdDrivenWorkflow, quickFixWorkflow } from '@/lib/factory/workflows.fixture';

const mockAdmitFactoryApiRequest = jest.fn();
const mockListFactoryConfigurationsForOwner = jest.fn();
const mockCreateFactoryConfigurationForOwner = jest.fn();
const mockGetFactoryConfigurationForOwner = jest.fn();
const mockReviseFactoryConfigurationForOwner = jest.fn();
const mockReadFactoryConfigurationRevisionForOwner = jest.fn();
const mockReadFactoryConfigurationJournalForOwner = jest.fn();

jest.mock('@/lib/factory/api-access', () => ({
  admitFactoryApiRequest: mockAdmitFactoryApiRequest,
}));
jest.mock('@/lib/factory/runtime', () => ({
  listFactoryConfigurationsForOwner: mockListFactoryConfigurationsForOwner,
  createFactoryConfigurationForOwner: mockCreateFactoryConfigurationForOwner,
  getFactoryConfigurationForOwner: mockGetFactoryConfigurationForOwner,
  reviseFactoryConfigurationForOwner: mockReviseFactoryConfigurationForOwner,
  readFactoryConfigurationRevisionForOwner: mockReadFactoryConfigurationRevisionForOwner,
  readFactoryConfigurationJournalForOwner: mockReadFactoryConfigurationJournalForOwner,
}));

const ownerId = 'github-owner';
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
  return import('@/app/api/factory/configurations/route');
}

async function itemRoute() {
  return import('@/app/api/factory/configurations/[configurationId]/route');
}

async function revisionRoute() {
  return import('@/app/api/factory/configurations/[configurationId]/revisions/[revisionId]/route');
}

async function journalRoute() {
  return import('@/app/api/factory/configurations/[configurationId]/journal/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

describe('Factory configuration routes', () => {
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
    expect(mockAdmitFactoryApiRequest).not.toHaveBeenCalled();
  });

  it('passes admission refusals through unchanged and never calls storage', async () => {
    const refusal = new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
    mockAdmitFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });
    const { GET, POST } = await collectionRoute();
    await expect(GET(jsonRequest(`https://example.com/api/factory/configurations`))).resolves.toBe(
      refusal
    );
    await expect(
      POST(
        jsonRequest(`https://example.com/api/factory/configurations`, {
          method: 'POST',
          headers: { 'idempotency-key': 'create-key' },
        })
      )
    ).resolves.toBe(refusal);
    expect(mockListFactoryConfigurationsForOwner).not.toHaveBeenCalled();
    expect(mockCreateFactoryConfigurationForOwner).not.toHaveBeenCalled();
  });

  it('lists only the admitted owner configurations with private no-store JSON', async () => {
    mockListFactoryConfigurationsForOwner.mockResolvedValue([summary]);
    const { GET } = await collectionRoute();
    const response = await GET(
      jsonRequest(`https://example.com/api/factory/configurations?ownerId=${otherId}`)
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(response.json()).resolves.toEqual({ configurations: [summary] });
    expect(mockListFactoryConfigurationsForOwner).toHaveBeenCalledWith(ownerId);
  });

  it('returns 503 with a fixed warning on list failure without leaking details', async () => {
    mockListFactoryConfigurationsForOwner.mockRejectedValue(
      new Error('postgres://secret-host/factory?password=secret')
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { GET } = await collectionRoute();
    const response = await GET(jsonRequest(`https://example.com/api/factory/configurations`));
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('Factory configurations read unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('validates create keys bodies and payload limits before storage', async () => {
    const { POST } = await collectionRoute();
    const url = 'https://example.com/api/factory/configurations';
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
    expect(mockCreateFactoryConfigurationForOwner).not.toHaveBeenCalled();
  });

  it('treats an empty chunked POST body as optional while rejecting malformed bodies', async () => {
    const { POST } = await collectionRoute();
    const url = 'https://example.com/api/factory/configurations';
    mockCreateFactoryConfigurationForOwner.mockResolvedValueOnce({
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
    mockAdmitFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      credential: 'browser',
    });
    const collection = await collectionRoute();
    const item = await itemRoute();
    const url = 'https://example.com/api/factory/configurations';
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
    expect(mockCreateFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockCreateFactoryConfigurationForOwner.mockResolvedValueOnce({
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

    mockCreateFactoryConfigurationForOwner.mockResolvedValueOnce({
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
    expect(mockReviseFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockReviseFactoryConfigurationForOwner.mockResolvedValueOnce({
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
    const url = 'https://example.com/api/factory/configurations';
    mockCreateFactoryConfigurationForOwner.mockResolvedValueOnce({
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
    expect(mockCreateFactoryConfigurationForOwner).toHaveBeenCalledWith(ownerId, 'create-key', {});

    mockCreateFactoryConfigurationForOwner.mockResolvedValueOnce({
      status: 'replayed',
      response: summary,
    });
    const replayed = await POST(
      new Request(url, { method: 'POST', headers: { 'idempotency-key': 'create-key' } })
    );
    expect(replayed.status).toBe(200);
    await expect(replayed.json()).resolves.toEqual(summary);

    mockCreateFactoryConfigurationForOwner.mockResolvedValueOnce({ status: 'conflict' });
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
    const url = 'https://example.com/api/factory/configurations';
    mockCreateFactoryConfigurationForOwner.mockResolvedValue({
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
    expect(mockCreateFactoryConfigurationForOwner).toHaveBeenCalledWith(
      ownerId,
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
    const editUrl = `https://example.com/api/factory/configurations/${configurationId}`;
    const params = { params: Promise.resolve({ configurationId }) };
    mockReviseFactoryConfigurationForOwner.mockResolvedValue({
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
    expect(mockReviseFactoryConfigurationForOwner).toHaveBeenCalledWith(ownerId, configurationId, {
      idempotencyKey: 'workflow-edit-key',
      expectedVersion: 1,
      workflow: prdDrivenWorkflow,
    });

    const cleared = await PATCH(
      jsonRequest(editUrl, {
        method: 'PATCH',
        headers: { 'idempotency-key': 'workflow-clear-key' },
        body: { expectedVersion: 1, workflow: null },
      }),
      params
    );
    expect(cleared.status).toBe(200);
    expect(mockReviseFactoryConfigurationForOwner).toHaveBeenCalledWith(ownerId, configurationId, {
      idempotencyKey: 'workflow-clear-key',
      expectedVersion: 1,
      workflow: null,
    });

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

  it('maps create storage failures to 503 without storage details', async () => {
    mockCreateFactoryConfigurationForOwner.mockRejectedValue(new Error('private blob URL secret'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { POST } = await collectionRoute();
    const response = await POST(
      jsonRequest('https://example.com/api/factory/configurations', {
        method: 'POST',
        headers: { 'idempotency-key': 'create-key' },
      })
    );
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('Factory configuration write unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('reads one configuration for the admitted owner and hides missing or invalid IDs', async () => {
    const { GET } = await itemRoute();
    mockGetFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    const found = await GET(
      jsonRequest(`https://example.com/api/factory/configurations/${configurationId}`),
      { params: Promise.resolve({ configurationId }) }
    );
    expect(found.status).toBe(200);
    await expect(found.json()).resolves.toEqual(summary);
    expect(mockGetFactoryConfigurationForOwner).toHaveBeenCalledWith(ownerId, configurationId);

    mockGetFactoryConfigurationForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await GET(jsonRequest(`https://example.com/api/factory/configurations/${otherId}`), {
        params: Promise.resolve({ configurationId: otherId }),
      }),
      404,
      'not_found'
    );
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/factory/configurations/not-a-uuid'), {
        params: Promise.resolve({ configurationId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
    expect(mockGetFactoryConfigurationForOwner).toHaveBeenCalledTimes(2);
  });

  it('validates and maps version-guarded configuration edits', async () => {
    const { PATCH } = await itemRoute();
    const url = `https://example.com/api/factory/configurations/${configurationId}`;
    const params = { params: Promise.resolve({ configurationId }) };
    await expectErrorResponse(
      await PATCH(
        jsonRequest('https://example.com/api/factory/configurations/not-a-uuid', {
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
    expect(mockReviseFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockReviseFactoryConfigurationForOwner.mockResolvedValueOnce({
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
    expect(mockReviseFactoryConfigurationForOwner).toHaveBeenCalledWith(ownerId, configurationId, {
      idempotencyKey: 'edit-key',
      expectedVersion: 1,
      prompt: 'Updated prompt',
      skills: [{ name: 'planning', text: 'Updated skill' }],
    });

    for (const [result, status, error] of [
      [{ status: 'replayed', response: summary }, 200, null],
      [{ status: 'not_found' }, 404, 'not_found'],
      [{ status: 'stale_version' }, 409, 'stale_version'],
      [{ status: 'conflict' }, 409, 'idempotency_conflict'],
    ] as const) {
      mockReviseFactoryConfigurationForOwner.mockResolvedValueOnce(result);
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
    mockReviseFactoryConfigurationForOwner.mockRejectedValue(new Error('secret provider url'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { PATCH } = await itemRoute();
    const response = await PATCH(
      jsonRequest(`https://example.com/api/factory/configurations/${configurationId}`, {
        method: 'PATCH',
        headers: { 'idempotency-key': 'edit-key' },
        body: { expectedVersion: 1, prompt: 'x' },
      }),
      { params: Promise.resolve({ configurationId }) }
    );
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('Factory configuration write unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('reads immutable revisions only for the admitted owner and configuration', async () => {
    const { GET } = await revisionRoute();
    const params = { params: Promise.resolve({ configurationId, revisionId }) };
    mockReadFactoryConfigurationRevisionForOwner.mockResolvedValueOnce({
      ...revision,
      prompt: 'private prompt text',
    });
    const response = await GET(
      jsonRequest(
        `https://example.com/api/factory/configurations/${configurationId}/revisions/${revisionId}`
      ),
      params
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual({
      ...revision,
      prompt: 'private prompt text',
    });
    expect(mockReadFactoryConfigurationRevisionForOwner).toHaveBeenCalledWith(
      ownerId,
      configurationId,
      revisionId
    );

    mockReadFactoryConfigurationRevisionForOwner.mockResolvedValueOnce(null);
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
    expect(mockReadFactoryConfigurationRevisionForOwner).toHaveBeenCalledTimes(2);
  });

  it('returns 503 for revision storage failures with a fixed warning', async () => {
    mockReadFactoryConfigurationRevisionForOwner.mockRejectedValue(new Error('secret blob key'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { GET } = await revisionRoute();
    const response = await GET(jsonRequest('https://example.com'), {
      params: Promise.resolve({ configurationId, revisionId }),
    });
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('Factory configuration revision read unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('reads owner and configuration scoped journal pages with cursor validation', async () => {
    const { GET } = await journalRoute();
    const baseUrl = `https://example.com/api/factory/configurations/${configurationId}/journal`;
    const params = { params: Promise.resolve({ configurationId }) };

    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/factory/configurations/not-a-uuid/journal'), {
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
    expect(mockGetFactoryConfigurationForOwner).not.toHaveBeenCalled();

    mockGetFactoryConfigurationForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(jsonRequest(baseUrl), params), 404, 'not_found');
    expect(mockReadFactoryConfigurationJournalForOwner).not.toHaveBeenCalled();

    mockGetFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    mockReadFactoryConfigurationJournalForOwner.mockRejectedValueOnce(
      new FactoryJournalCursorError()
    );
    await expectErrorResponse(
      await GET(jsonRequest(`${baseUrl}?cursor=${otherId}`), params),
      400,
      'invalid_cursor'
    );

    mockGetFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    const page = { entries: [], nextCursor: null };
    mockReadFactoryConfigurationJournalForOwner.mockResolvedValueOnce(page);
    const response = await GET(
      jsonRequest(`${baseUrl}?limit=5&cursor=${revisionId}&ownerId=${otherId}`),
      params
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(page);
    expect(mockReadFactoryConfigurationJournalForOwner).toHaveBeenCalledWith(
      ownerId,
      configurationId,
      { limit: 5, cursor: revisionId }
    );
  });

  it('returns 503 for journal failures with a fixed warning', async () => {
    mockGetFactoryConfigurationForOwner.mockResolvedValueOnce(summary);
    mockReadFactoryConfigurationJournalForOwner.mockRejectedValue(new Error('secret db detail'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { GET } = await journalRoute();
    const response = await GET(
      jsonRequest(`https://example.com/api/factory/configurations/${configurationId}/journal`),
      { params: Promise.resolve({ configurationId }) }
    );
    await expectErrorResponse(response, 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('Factory configuration journal read unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});

export {};
