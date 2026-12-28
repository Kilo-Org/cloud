import {
  KFactoryArtifactCursorError,
  KFactoryConsumptionCursorError,
} from '@/lib/kfactory/artifacts';

const mockAdmit = jest.fn();
const mockListArtifacts = jest.fn();
const mockPublishArtifact = jest.fn();
const mockGetArtifact = jest.fn();
const mockAcceptArtifact = jest.fn();
const mockWithdrawArtifact = jest.fn();
const mockRecordConsumption = jest.fn();
const mockAcknowledgeConsumption = jest.fn();
const mockListConsumptions = jest.fn();
const mockGetConsumption = jest.fn();
const mockGetArtifactConsumers = jest.fn();

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: (...args: unknown[]) => mockAdmit(...args),
}));
jest.mock('@/lib/kfactory/handoff-runtime', () => ({
  listKFactoryArtifactsForOwner: mockListArtifacts,
  publishKFactoryArtifactForOwner: mockPublishArtifact,
  getKFactoryArtifactForOwner: mockGetArtifact,
  acceptKFactoryArtifactForOwner: mockAcceptArtifact,
  withdrawKFactoryArtifactForOwner: mockWithdrawArtifact,
  recordKFactoryArtifactConsumptionForOwner: mockRecordConsumption,
  acknowledgeKFactoryArtifactConsumptionForOwner: mockAcknowledgeConsumption,
  listKFactoryArtifactConsumptionsForOwner: mockListConsumptions,
  getKFactoryArtifactConsumptionForOwner: mockGetConsumption,
  getKFactoryArtifactConsumersForOwner: mockGetArtifactConsumers,
}));

const ownerId = 'github-owner';
const actorUserId = 'github-actor';
const taskId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const publicationId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const olderPublicationId = '8b82e2a1-0c0a-4b78-b709-1d1afca32f7a';
const documentId = 'c9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b22';
const revisionId = 'd4f3d7a7-0c0a-4b78-b709-1d1afca32f7b';
const consumptionId = 'e4f3d7a7-0c0a-4b78-b709-1d1afca32f7c';
const createdAt = '2026-12-23T00:00:00.000Z';
const receipt = {
  id: consumptionId,
  taskId,
  consumerUnitId: 'B',
  publicationId,
  publicationVersion: 2,
  producerUnitId: 'A',
  documentId,
  documentName: 'contracts/api.md',
  documentScope: 'task' as const,
  documentUnitId: null,
  documentRetiredAt: null,
  documentRevisionId: revisionId,
  documentRevisionVersion: 2,
  documentRevisionRole: 'contract',
  documentRevisionMediaType: 'text/markdown',
  version: 1,
  attemptId: null,
  createdBy: ownerId,
  createdAt,
};
const summary = {
  id: publicationId,
  taskId,
  producerUnitId: 'A',
  documentId,
  documentName: 'contracts/api.md',
  documentScope: 'task' as const,
  documentUnitId: null,
  documentRetiredAt: null,
  version: 2,
  revision: {
    id: revisionId,
    documentId,
    version: 2,
    role: 'contract',
    mediaType: 'text/markdown',
    createdBy: ownerId,
    createdAt,
  },
  supersedesPublicationId: olderPublicationId,
  acceptance: {
    accepted: false,
    status: 'pending' as const,
    version: 0,
    decidedAt: null,
    decidedBy: null,
  },
  createdBy: ownerId,
  createdAt,
};
const acceptanceDecision = {
  publicationId,
  acceptance: {
    accepted: true,
    status: 'accepted' as const,
    version: 1,
    decidedAt: createdAt,
    decidedBy: ownerId,
  },
  receipt: {
    id: publicationId,
    action: 'accept' as const,
    actor: ownerId,
    version: 1,
    createdAt,
  },
};
const acknowledgment = {
  id: publicationId,
  taskId,
  consumptionId,
  consumerUnitId: 'B',
  publicationId,
  publicationVersion: 2,
  documentId,
  documentRevisionId: revisionId,
  actor: ownerId,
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

const collectionRoute = () => import('@/app/api/kfactory/tasks/[taskId]/artifacts/route');
const itemRoute = () => import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/route');
const acceptRoute = () =>
  import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/accept/route');
const withdrawRoute = () =>
  import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/withdraw/route');
const consumersRoute = () =>
  import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/consumers/route');
const consumptionsRoute = () => import('@/app/api/kfactory/tasks/[taskId]/consumptions/route');
const consumptionItemRoute = () =>
  import('@/app/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]/route');
const acknowledgeRoute = () =>
  import('@/app/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]/acknowledge/route');

const taskParams = () => ({ params: Promise.resolve({ taskId }) });
const publicationParams = () => ({ params: Promise.resolve({ taskId, publicationId }) });
const consumptionParams = () => ({ params: Promise.resolve({ taskId, consumptionId }) });

describe('KFactory artifact routes', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmit.mockResolvedValue({ allowed: true, ownerId, actorUserId, credential: 'bearer' });
  });

  it('rejects HEAD without admitting', async () => {
    const routes = [
      { head: (await collectionRoute()).HEAD, allow: 'GET, POST, OPTIONS' },
      { head: (await itemRoute()).HEAD, allow: 'GET, OPTIONS' },
      { head: (await acceptRoute()).HEAD, allow: 'POST, OPTIONS' },
      { head: (await withdrawRoute()).HEAD, allow: 'POST, OPTIONS' },
      { head: (await consumersRoute()).HEAD, allow: 'GET, POST, OPTIONS' },
      { head: (await consumptionsRoute()).HEAD, allow: 'GET, OPTIONS' },
      { head: (await consumptionItemRoute()).HEAD, allow: 'GET, OPTIONS' },
      { head: (await acknowledgeRoute()).HEAD, allow: 'POST, OPTIONS' },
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
    const accept = await acceptRoute();
    const withdraw = await withdrawRoute();
    const consumers = await consumersRoute();
    const consumptions = await consumptionsRoute();
    const consumptionItem = await consumptionItemRoute();
    const acknowledge = await acknowledgeRoute();
    const responses = await Promise.all([
      collection.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/artifacts`),
        taskParams()
      ),
      collection.POST(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/artifacts`, {
          method: 'POST',
          headers: { 'idempotency-key': 'publish-key' },
          body: { producerUnitId: 'A', documentRevisionId: revisionId },
        }),
        taskParams()
      ),
      item.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}`),
        publicationParams()
      ),
      accept.POST(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}/accept`,
          {
            method: 'POST',
            headers: { 'idempotency-key': 'accept-key' },
            body: { expectedVersion: 0 },
          }
        ),
        publicationParams()
      ),
      withdraw.POST(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}/withdraw`,
          {
            method: 'POST',
            headers: { 'idempotency-key': 'withdraw-key' },
            body: { expectedVersion: 1 },
          }
        ),
        publicationParams()
      ),
      consumers.GET(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}/consumers`
        ),
        publicationParams()
      ),
      consumers.POST(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}/consumers`,
          {
            method: 'POST',
            headers: { 'idempotency-key': 'consume-key' },
            body: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
          }
        ),
        publicationParams()
      ),
      consumptions.GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/consumptions`),
        taskParams()
      ),
      consumptionItem.GET(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/consumptions/${consumptionId}`
        ),
        consumptionParams()
      ),
      acknowledge.POST(
        jsonRequest(
          `https://example.com/api/kfactory/tasks/${taskId}/consumptions/${consumptionId}/acknowledge`,
          {
            method: 'POST',
            headers: { 'idempotency-key': 'ack-key' },
            body: { publicationId, expectedConsumptionVersion: 1 },
          }
        ),
        consumptionParams()
      ),
    ]);
    for (const response of responses) expect(response).toBe(refusal);
    for (const mock of [
      mockListArtifacts,
      mockPublishArtifact,
      mockGetArtifact,
      mockAcceptArtifact,
      mockWithdrawArtifact,
      mockRecordConsumption,
      mockAcknowledgeConsumption,
      mockListConsumptions,
      mockGetConsumption,
      mockGetArtifactConsumers,
    ]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('lists artifacts with bounded query parsing and cursor mapping', async () => {
    mockListArtifacts.mockResolvedValue({ status: 'ok', artifacts: [summary], nextCursor: null });
    const { GET } = await collectionRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/artifacts`;
    const ok = await GET(
      jsonRequest(
        `${url}?producerUnitId=A&consumerUnitId=B&documentId=${documentId}&role=contract&limit=5&cursor=${publicationId}`
      ),
      taskParams()
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ artifacts: [summary], nextCursor: null });
    expect(mockListArtifacts).toHaveBeenCalledWith(ownerId, taskId, {
      producerUnitId: 'A',
      consumerUnitId: 'B',
      documentId,
      role: 'contract',
      limit: 5,
      cursor: publicationId,
    });
    mockListArtifacts.mockRejectedValueOnce(new KFactoryArtifactCursorError());
    await expectErrorResponse(
      await GET(jsonRequest(`${url}?cursor=not-a-uuid`), taskParams()),
      400,
      'invalid_cursor'
    );
    for (const query of [
      '?limit=0',
      '?limit=101',
      '?limit=abc',
      '?producerUnitId=bad%20unit',
      '?consumerUnitId=bad%20unit',
      '?documentId=bad',
      '?role=Bad_Role',
    ]) {
      await expectErrorResponse(
        await GET(jsonRequest(`${url}${query}`), taskParams()),
        400,
        'invalid_request'
      );
    }
    for (const result of [{ status: 'invalid_request' }, { status: 'not_found' }] as const) {
      mockListArtifacts.mockResolvedValueOnce(result);
      await expectErrorResponse(
        await GET(jsonRequest(url), taskParams()),
        result.status === 'invalid_request' ? 400 : 404,
        result.status
      );
    }
    mockListArtifacts.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(await GET(jsonRequest(url), taskParams()), 503, 'unavailable');
    await expectErrorResponse(
      await GET(jsonRequest('https://example.com/api/kfactory/tasks/not-a-uuid/artifacts'), {
        params: Promise.resolve({ taskId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
  });

  it('publishes artifacts with idempotency, bounds and result mapping', async () => {
    const { POST } = await collectionRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/artifacts`;
    const body = { producerUnitId: 'A', documentRevisionId: revisionId };
    await expectErrorResponse(
      await POST(jsonRequest(url, { method: 'POST', body }), taskParams()),
      400,
      'invalid_idempotency_key'
    );
    mockAdmit.mockResolvedValueOnce({ allowed: true, ownerId, actorUserId, credential: 'browser' });
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'publish-key', origin: 'https://evil.example' },
          body,
        }),
        taskParams()
      ),
      403,
      'cross_origin_request'
    );
    mockAdmit.mockResolvedValueOnce({ allowed: true, ownerId, actorUserId, credential: 'browser' });
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: {
            'idempotency-key': 'publish-key',
            'content-type': 'text/plain',
            'sec-fetch-site': 'same-origin',
          },
          body,
        }),
        taskParams()
      ),
      415,
      'unsupported_media_type'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'publish-key' },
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
          headers: { 'idempotency-key': 'publish-key' },
          rawBody: 'x'.repeat(2 * 1024 * 1024 + 1),
        }),
        taskParams()
      ),
      413,
      'payload_too_large'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'publish-key' },
          body: { producerUnitId: 'A', documentRevisionId: revisionId, extra: true },
        }),
        taskParams()
      ),
      400,
      'invalid_request'
    );
    for (const [result, status] of [
      [{ status: 'applied', response: summary }, 201],
      [{ status: 'replayed', response: summary }, 200],
    ] as const) {
      mockPublishArtifact.mockResolvedValueOnce(result);
      const response = await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'publish-key' },
          body,
        }),
        taskParams()
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual(summary);
    }
    expect(mockPublishArtifact).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      taskId,
      'publish-key',
      body
    );
    for (const [status, expectedStatus, expectedError] of [
      ['invalid_request', 400, 'invalid_request'],
      ['not_found', 404, 'not_found'],
      ['wrong_producer', 409, 'wrong_producer'],
      ['document_retired', 409, 'document_retired'],
      ['conflict', 409, 'idempotency_conflict'],
    ] as const) {
      mockPublishArtifact.mockResolvedValueOnce({ status });
      await expectErrorResponse(
        await POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'publish-key' },
            body,
          }),
          taskParams()
        ),
        expectedStatus,
        expectedError
      );
    }
    mockPublishArtifact.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'publish-key' },
          body,
        }),
        taskParams()
      ),
      503,
      'unavailable'
    );
  });

  it('reads artifact detail and maps acceptance and withdrawal decisions', async () => {
    const { GET } = await itemRoute();
    const detail = { ...summary, acceptanceHistory: [] };
    mockGetArtifact.mockResolvedValueOnce(detail);
    const read = await GET(
      jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}`),
      publicationParams()
    );
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toEqual(detail);
    expect(mockGetArtifact).toHaveBeenCalledWith(ownerId, taskId, publicationId);
    mockGetArtifact.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}`),
        publicationParams()
      ),
      404,
      'not_found'
    );
    mockGetArtifact.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await GET(
        jsonRequest(`https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}`),
        publicationParams()
      ),
      503,
      'unavailable'
    );

    for (const entry of [
      { route: await acceptRoute(), action: 'accept' as const, mock: mockAcceptArtifact },
      { route: await withdrawRoute(), action: 'withdraw' as const, mock: mockWithdrawArtifact },
    ]) {
      const url = `https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}/${entry.action}`;
      await expectErrorResponse(
        await entry.route.POST(
          jsonRequest(url, { method: 'POST', body: { expectedVersion: 0 } }),
          publicationParams()
        ),
        400,
        'invalid_idempotency_key'
      );
      await expectErrorResponse(
        await entry.route.POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'decision-key' },
            rawBody: '{',
          }),
          publicationParams()
        ),
        400,
        'invalid_request'
      );
      await expectErrorResponse(
        await entry.route.POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'decision-key' },
            body: { expectedVersion: -1 },
          }),
          publicationParams()
        ),
        400,
        'invalid_request'
      );
      for (const [result, status] of [
        [{ status: 'applied', response: acceptanceDecision }, 200],
        [{ status: 'replayed', response: acceptanceDecision }, 200],
      ] as const) {
        entry.mock.mockResolvedValueOnce(result);
        const response = await entry.route.POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'decision-key' },
            body: { expectedVersion: 0 },
          }),
          publicationParams()
        );
        expect(response.status).toBe(status);
        await expect(response.json()).resolves.toEqual(acceptanceDecision);
      }
      expect(entry.mock).toHaveBeenCalledWith(
        ownerId,
        actorUserId,
        taskId,
        publicationId,
        'decision-key',
        {
          expectedVersion: 0,
        }
      );
      for (const [status, expectedStatus] of [
        ['not_found', 404],
        ['stale_acceptance', 409],
        ['already_accepted', 409],
        ['not_accepted', 409],
        ['conflict', 409],
      ] as const) {
        entry.mock.mockResolvedValueOnce({ status });
        const response = await entry.route.POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'decision-key' },
            body: { expectedVersion: 0 },
          }),
          publicationParams()
        );
        expect(response.status).toBe(expectedStatus);
      }
      entry.mock.mockRejectedValueOnce(new Error('down'));
      await expectErrorResponse(
        await entry.route.POST(
          jsonRequest(url, {
            method: 'POST',
            headers: { 'idempotency-key': 'decision-key' },
            body: { expectedVersion: 0 },
          }),
          publicationParams()
        ),
        503,
        'unavailable'
      );
    }
  });

  it('reads consumers and records pins and acknowledgments with mapped errors', async () => {
    const consumersRouteModule = await consumersRoute();
    const url = `https://example.com/api/kfactory/tasks/${taskId}/artifacts/${publicationId}/consumers`;
    const consumersResult = {
      publication: summary,
      policy: 'revalidate' as const,
      consumers: [],
      affectedCount: 0,
    };
    mockGetArtifactConsumers.mockResolvedValueOnce(consumersResult);
    const consumers = await consumersRouteModule.GET(
      jsonRequest(`${url}?affected=true`),
      publicationParams()
    );
    expect(consumers.status).toBe(200);
    await expect(consumers.json()).resolves.toEqual(consumersResult);
    expect(mockGetArtifactConsumers).toHaveBeenCalledWith(ownerId, taskId, publicationId, {
      affectedOnly: true,
    });
    await expectErrorResponse(
      await consumersRouteModule.GET(jsonRequest(`${url}?affected=yes`), publicationParams()),
      400,
      'invalid_request'
    );
    mockGetArtifactConsumers.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await consumersRouteModule.GET(jsonRequest(url), publicationParams()),
      404,
      'not_found'
    );
    mockGetArtifactConsumers.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await consumersRouteModule.GET(jsonRequest(url), publicationParams()),
      503,
      'unavailable'
    );

    await expectErrorResponse(
      await consumersRouteModule.POST(
        jsonRequest(url, { method: 'POST', body: { consumerUnitId: 'B' } }),
        publicationParams()
      ),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await consumersRouteModule.POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'consume-key' },
          rawBody: 'x'.repeat(2 * 1024 * 1024 + 1),
        }),
        publicationParams()
      ),
      413,
      'payload_too_large'
    );
    const pinBody = { consumerUnitId: 'B', expectedConsumptionVersion: 0 };
    for (const [result, status] of [
      [{ status: 'applied', response: receipt }, 201],
      [{ status: 'replayed', response: receipt }, 200],
    ] as const) {
      mockRecordConsumption.mockResolvedValueOnce(result);
      const response = await consumersRouteModule.POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'consume-key' },
          body: pinBody,
        }),
        publicationParams()
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual(receipt);
    }
    expect(mockRecordConsumption).toHaveBeenLastCalledWith(
      ownerId,
      actorUserId,
      taskId,
      publicationId,
      'consume-key',
      pinBody
    );
    for (const [status, expectedStatus] of [
      ['invalid_request', 400],
      ['not_found', 404],
      ['unverified_attempt', 409],
      ['stale_version', 409],
      ['conflict', 409],
    ] as const) {
      mockRecordConsumption.mockResolvedValueOnce({ status });
      const response = await consumersRouteModule.POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'consume-key' },
          body: pinBody,
        }),
        publicationParams()
      );
      expect(response.status).toBe(expectedStatus);
    }
    mockRecordConsumption.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await consumersRouteModule.POST(
        jsonRequest(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'consume-key' },
          body: pinBody,
        }),
        publicationParams()
      ),
      503,
      'unavailable'
    );

    const consumptions = await consumptionsRoute();
    const listUrl = `https://example.com/api/kfactory/tasks/${taskId}/consumptions`;
    mockListConsumptions.mockResolvedValueOnce({
      status: 'ok',
      consumptions: [{ ...receipt, current: true }],
      nextCursor: null,
    });
    const listed = await consumptions.GET(
      jsonRequest(
        `${listUrl}?consumerUnitId=B&documentId=${documentId}&publicationId=${publicationId}&current=true&limit=5&cursor=${consumptionId}`
      ),
      taskParams()
    );
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toEqual({
      consumptions: [{ ...receipt, current: true }],
      nextCursor: null,
    });
    expect(mockListConsumptions).toHaveBeenCalledWith(ownerId, taskId, {
      consumerUnitId: 'B',
      documentId,
      publicationId,
      currentOnly: true,
      limit: 5,
      cursor: consumptionId,
    });
    mockListConsumptions.mockRejectedValueOnce(new KFactoryConsumptionCursorError());
    await expectErrorResponse(
      await consumptions.GET(jsonRequest(`${listUrl}?cursor=not-a-uuid`), taskParams()),
      400,
      'invalid_cursor'
    );
    for (const query of [
      '?limit=0',
      '?limit=101',
      '?consumerUnitId=bad%20unit',
      '?documentId=bad',
      '?publicationId=bad',
      '?current=yes',
    ]) {
      await expectErrorResponse(
        await consumptions.GET(jsonRequest(`${listUrl}${query}`), taskParams()),
        400,
        'invalid_request'
      );
    }
    mockListConsumptions.mockResolvedValueOnce({ status: 'not_found' });
    await expectErrorResponse(
      await consumptions.GET(jsonRequest(listUrl), taskParams()),
      404,
      'not_found'
    );
    mockListConsumptions.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await consumptions.GET(jsonRequest(listUrl), taskParams()),
      503,
      'unavailable'
    );

    const consumptionItem = await consumptionItemRoute();
    const itemUrl = `https://example.com/api/kfactory/tasks/${taskId}/consumptions/${consumptionId}`;
    mockGetConsumption.mockResolvedValueOnce({ ...receipt, current: true });
    const itemResponse = await consumptionItem.GET(jsonRequest(itemUrl), consumptionParams());
    expect(itemResponse.status).toBe(200);
    await expect(itemResponse.json()).resolves.toEqual({ ...receipt, current: true });
    mockGetConsumption.mockResolvedValueOnce(null);
    await expectErrorResponse(
      await consumptionItem.GET(jsonRequest(itemUrl), consumptionParams()),
      404,
      'not_found'
    );
    mockGetConsumption.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await consumptionItem.GET(jsonRequest(itemUrl), consumptionParams()),
      503,
      'unavailable'
    );

    const acknowledge = await acknowledgeRoute();
    const ackUrl = `https://example.com/api/kfactory/tasks/${taskId}/consumptions/${consumptionId}/acknowledge`;
    const ackBody = { publicationId, expectedConsumptionVersion: 1 };
    await expectErrorResponse(
      await acknowledge.POST(
        jsonRequest(ackUrl, { method: 'POST', body: ackBody }),
        consumptionParams()
      ),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await acknowledge.POST(
        jsonRequest(ackUrl, {
          method: 'POST',
          headers: { 'idempotency-key': 'ack-key' },
          body: { publicationId, expectedConsumptionVersion: 0 },
        }),
        consumptionParams()
      ),
      400,
      'invalid_request'
    );
    for (const [result, status] of [
      [{ status: 'applied', response: acknowledgment }, 201],
      [{ status: 'replayed', response: acknowledgment }, 200],
    ] as const) {
      mockAcknowledgeConsumption.mockResolvedValueOnce(result);
      const response = await acknowledge.POST(
        jsonRequest(ackUrl, {
          method: 'POST',
          headers: { 'idempotency-key': 'ack-key' },
          body: ackBody,
        }),
        consumptionParams()
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual(acknowledgment);
    }
    for (const [status, expectedStatus] of [
      ['invalid_request', 400],
      ['not_found', 404],
      ['stale_version', 409],
      ['already_current', 409],
      ['already_acknowledged', 409],
      ['conflict', 409],
    ] as const) {
      mockAcknowledgeConsumption.mockResolvedValueOnce({ status });
      const response = await acknowledge.POST(
        jsonRequest(ackUrl, {
          method: 'POST',
          headers: { 'idempotency-key': 'ack-key' },
          body: ackBody,
        }),
        consumptionParams()
      );
      expect(response.status).toBe(expectedStatus);
    }
    mockAcknowledgeConsumption.mockRejectedValueOnce(new Error('down'));
    await expectErrorResponse(
      await acknowledge.POST(
        jsonRequest(ackUrl, {
          method: 'POST',
          headers: { 'idempotency-key': 'ack-key' },
          body: ackBody,
        }),
        consumptionParams()
      ),
      503,
      'unavailable'
    );
  });
});
