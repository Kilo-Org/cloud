const mockAdmitFactoryApiRequest = jest.fn();
const mockListKFactoryMessagesForOwner = jest.fn();
const mockCreateKFactoryMessageForOwner = jest.fn();

jest.mock('@/lib/kfactory/factory-adapter', () => {
  const actual = jest.requireActual('@/lib/kfactory/factory-adapter');
  return {
    ...actual,
    admitFactoryApiRequest: (...args: unknown[]) => mockAdmitFactoryApiRequest(...args),
  };
});
jest.mock('@/lib/kfactory/messages-runtime', () => ({
  listKFactoryMessagesForOwner: (...args: unknown[]) => mockListKFactoryMessagesForOwner(...args),
  createKFactoryMessageForOwner: (...args: unknown[]) => mockCreateKFactoryMessageForOwner(...args),
}));

import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { KFactoryMessageCursorError } from '@/lib/kfactory/messages';

const ownerId = 'github-owner';
const taskId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const messageId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const parentMessageId = 'f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a';
const createdAt = '2026-12-22T00:00:00.000Z';
const summary = {
  id: messageId,
  taskId,
  kind: 'question' as const,
  actor: { kind: 'user' as const, userId: ownerId },
  sourceUnitId: 'unit-a',
  targetUnitId: 'unit-b',
  replyToMessageId: null,
  threadId: messageId,
  documentId: null,
  documentRevisionId: null,
  version: 1,
  createdAt,
};
const createBody = {
  kind: 'update',
  body: 'PRIVATE_MESSAGE_BODY Task update.',
};

function request(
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
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined,
  });
}

async function collectionRoute() {
  return import('@/app/api/kfactory/tasks/[taskId]/messages/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

function allowedAdmission(credential: 'bearer' | 'browser' = 'bearer') {
  mockAdmitFactoryApiRequest.mockResolvedValueOnce({
    allowed: true,
    ownerId,
    credential,
  });
}

describe('KFactory task messages collection route', () => {
  const url = `https://app.kilo.ai/api/kfactory/tasks/${taskId}/messages`;
  const params = () => ({ params: Promise.resolve({ taskId }) });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects HEAD without admission and returns the allowed methods', async () => {
    const { HEAD } = await collectionRoute();
    const response = HEAD();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST, OPTIONS');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mockAdmitFactoryApiRequest).not.toHaveBeenCalled();
  });

  it('returns admission refusals before reading query or body', async () => {
    const { GET, POST } = await collectionRoute();
    mockAdmitFactoryApiRequest.mockResolvedValueOnce({
      allowed: false,
      response: new Response(null, { status: 404 }),
    });
    const getResponse = await GET(request(url), params());
    expect(getResponse.status).toBe(404);
    mockAdmitFactoryApiRequest.mockResolvedValueOnce({
      allowed: false,
      response: new Response(null, { status: 503 }),
    });
    const postResponse = await POST(request(url, { method: 'POST', body: createBody }), params());
    expect(postResponse.status).toBe(503);
    expect(mockListKFactoryMessagesForOwner).not.toHaveBeenCalled();
    expect(mockCreateKFactoryMessageForOwner).not.toHaveBeenCalled();
  });

  it('validates task ids and list query parameters', async () => {
    const { GET } = await collectionRoute();
    allowedAdmission();
    await expectErrorResponse(
      await GET(request(`https://app.kilo.ai/api/kfactory/tasks/not-a-uuid/messages`), {
        params: Promise.resolve({ taskId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
    const invalidQueries = [
      '?limit=0',
      '?limit=101',
      '?limit=1.5',
      '?kind=chat',
      '?openQuestions=yes',
      '?sourceUnitId=bad!',
      '?targetUnitId=bad!',
      '?threadId=not-a-uuid',
      '?replyToMessageId=not-a-uuid',
      '?actor=forged',
      '?kind=update&kind=question',
    ];
    for (const query of invalidQueries) {
      allowedAdmission();
      await expectErrorResponse(
        await GET(request(`${url}${query}`), params()),
        400,
        'invalid_request'
      );
    }
    expect(mockListKFactoryMessagesForOwner).not.toHaveBeenCalled();
  });

  it('lists messages with filters, cursor and error mappings', async () => {
    const { GET } = await collectionRoute();
    mockListKFactoryMessagesForOwner.mockResolvedValueOnce({
      status: 'ok',
      messages: [summary],
      nextCursor: messageId,
    });
    allowedAdmission();
    const response = await GET(
      request(
        `${url}?kind=question&sourceUnitId=unit-a&targetUnitId=unit-b&threadId=${messageId}&replyToMessageId=${parentMessageId}&openQuestions=true&limit=25&cursor=${parentMessageId}`
      ),
      params()
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(response.json()).resolves.toEqual({
      messages: [summary],
      nextCursor: messageId,
    });
    expect(mockListKFactoryMessagesForOwner).toHaveBeenCalledWith(ownerId, taskId, {
      kind: 'question',
      sourceUnitId: 'unit-a',
      targetUnitId: 'unit-b',
      threadId: messageId,
      replyToMessageId: parentMessageId,
      openQuestions: true,
      limit: 25,
      cursor: parentMessageId,
    });

    mockListKFactoryMessagesForOwner.mockResolvedValueOnce({ status: 'invalid_request' });
    allowedAdmission();
    await expectErrorResponse(await GET(request(url), params()), 400, 'invalid_request');

    mockListKFactoryMessagesForOwner.mockResolvedValueOnce({ status: 'not_found' });
    allowedAdmission();
    await expectErrorResponse(await GET(request(url), params()), 404, 'not_found');

    mockListKFactoryMessagesForOwner.mockRejectedValueOnce(new KFactoryMessageCursorError());
    allowedAdmission();
    await expectErrorResponse(await GET(request(url), params()), 400, 'invalid_cursor');

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockListKFactoryMessagesForOwner.mockRejectedValueOnce(
      new Error('PRIVATE_MESSAGE_BODY exploded')
    );
    allowedAdmission();
    await expectErrorResponse(await GET(request(url), params()), 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('KFactory messages read unavailable');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('PRIVATE_MESSAGE_BODY');
    warn.mockRestore();
  });

  it('guards browser writes with origin and JSON content-type checks', async () => {
    const { POST } = await collectionRoute();
    allowedAdmission('browser');
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: {
            origin: 'https://evil.example',
            'idempotency-key': 'message-key',
          },
          body: createBody,
        }),
        params()
      ),
      403,
      'cross_origin_request'
    );
    allowedAdmission('browser');
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: {
            'idempotency-key': 'message-key',
            'content-type': 'text/plain',
            origin: APP_URL,
            'sec-fetch-site': 'same-origin',
          },
          rawBody: JSON.stringify(createBody),
        }),
        params()
      ),
      415,
      'unsupported_media_type'
    );
    expect(mockCreateKFactoryMessageForOwner).not.toHaveBeenCalled();
  });

  it('validates idempotency keys, request limits, JSON and schemas', async () => {
    const { POST } = await collectionRoute();
    allowedAdmission();
    await expectErrorResponse(
      await POST(request(url, { method: 'POST', body: createBody }), params()),
      400,
      'invalid_idempotency_key'
    );
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'invalid key' },
          body: createBody,
        }),
        params()
      ),
      400,
      'invalid_idempotency_key'
    );
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
          rawBody: `{"kind":"update","body":"${'x'.repeat(1024 * 1024)}"}`,
        }),
        params()
      ),
      413,
      'payload_too_large'
    );
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
        }),
        params()
      ),
      400,
      'invalid_request'
    );
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
          rawBody: '{invalid',
        }),
        params()
      ),
      400,
      'invalid_request'
    );
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
          body: { kind: 'update', body: 'Forged.', actor: { kind: 'user', userId: 'x' } },
        }),
        params()
      ),
      400,
      'invalid_request'
    );
    expect(mockCreateKFactoryMessageForOwner).not.toHaveBeenCalled();
  });

  it('maps create results and keeps failure logs free of message text', async () => {
    const { POST } = await collectionRoute();
    mockCreateKFactoryMessageForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: summary,
    });
    allowedAdmission();
    const applied = await POST(
      request(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'message-key' },
        body: createBody,
      }),
      params()
    );
    expect(applied.status).toBe(201);
    expect(applied.headers.get('cache-control')).toBe('private, no-store');
    await expect(applied.json()).resolves.toEqual(summary);
    expect(mockCreateKFactoryMessageForOwner).toHaveBeenCalledWith(
      ownerId,
      taskId,
      'message-key',
      createBody
    );

    mockCreateKFactoryMessageForOwner.mockResolvedValueOnce({
      status: 'replayed',
      response: summary,
    });
    allowedAdmission();
    const replayed = await POST(
      request(url, {
        method: 'POST',
        headers: { 'idempotency-key': 'message-key' },
        body: createBody,
      }),
      params()
    );
    expect(replayed.status).toBe(200);
    await expect(replayed.json()).resolves.toEqual(summary);

    mockCreateKFactoryMessageForOwner.mockResolvedValueOnce({ status: 'invalid_request' });
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
          body: createBody,
        }),
        params()
      ),
      400,
      'invalid_request'
    );

    mockCreateKFactoryMessageForOwner.mockResolvedValueOnce({ status: 'not_found' });
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
          body: createBody,
        }),
        params()
      ),
      404,
      'not_found'
    );

    mockCreateKFactoryMessageForOwner.mockResolvedValueOnce({ status: 'conflict' });
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
          body: createBody,
        }),
        params()
      ),
      409,
      'idempotency_conflict'
    );

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockCreateKFactoryMessageForOwner.mockRejectedValueOnce(
      new Error('PRIVATE_MESSAGE_BODY write failed')
    );
    allowedAdmission();
    await expectErrorResponse(
      await POST(
        request(url, {
          method: 'POST',
          headers: { 'idempotency-key': 'message-key' },
          body: createBody,
        }),
        params()
      ),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('KFactory message write unavailable');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('PRIVATE_MESSAGE_BODY');
    warn.mockRestore();
  });
});
