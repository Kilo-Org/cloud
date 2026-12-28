const mockAdmitKFactoryApiRequest = jest.fn();
const mockGetKFactoryMessageForOwner = jest.fn();

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: (...args: unknown[]) => mockAdmitKFactoryApiRequest(...args),
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  getKFactoryMessageForOwner: (...args: unknown[]) => mockGetKFactoryMessageForOwner(...args),
}));

const ownerId = 'github-owner';
const actorUserId = 'github-actor';
const taskId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const messageId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const createdAt = '2026-12-22T00:00:00.000Z';
const message = {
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
  body: 'PRIVATE_MESSAGE_BODY exact question text.',
};

function request(url: string, method = 'GET') {
  return new Request(url, { method });
}

async function itemRoute() {
  return import('@/app/api/kfactory/tasks/[taskId]/messages/[messageId]/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

describe('KFactory task message item route', () => {
  const url = `https://app.kilo.ai/api/kfactory/tasks/${taskId}/messages/${messageId}`;
  const params = (overrides: { taskId?: string; messageId?: string } = {}) => ({
    params: Promise.resolve({
      taskId: overrides.taskId ?? taskId,
      messageId: overrides.messageId ?? messageId,
    }),
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects HEAD without admission and returns the allowed methods', async () => {
    const { HEAD } = await itemRoute();
    const response = HEAD();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, OPTIONS');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mockAdmitKFactoryApiRequest).not.toHaveBeenCalled();
  });

  it('returns admission refusals before reading params', async () => {
    const { GET } = await itemRoute();
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: false,
      response: new Response(null, { status: 404 }),
    });
    const response = await GET(request(url), params());
    expect(response.status).toBe(404);
    expect(mockGetKFactoryMessageForOwner).not.toHaveBeenCalled();
  });

  it('validates task and message ids and maps not found', async () => {
    const { GET } = await itemRoute();
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'bearer',
    });
    await expectErrorResponse(
      await GET(request(url), params({ taskId: 'not-a-uuid' })),
      404,
      'not_found'
    );
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'bearer',
    });
    await expectErrorResponse(
      await GET(request(url), params({ messageId: 'not-a-uuid' })),
      404,
      'not_found'
    );
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'bearer',
    });
    mockGetKFactoryMessageForOwner.mockResolvedValueOnce(null);
    await expectErrorResponse(await GET(request(url), params()), 404, 'not_found');
    expect(mockGetKFactoryMessageForOwner).toHaveBeenCalledWith(ownerId, taskId, messageId);
  });

  it('returns the exact body only for the authenticated message read', async () => {
    const { GET } = await itemRoute();
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'bearer',
    });
    mockGetKFactoryMessageForOwner.mockResolvedValueOnce(message);
    const response = await GET(request(url), params());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    await expect(response.json()).resolves.toEqual(message);
  });

  it('returns a static unavailable response without logging message text', async () => {
    const { GET } = await itemRoute();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockAdmitKFactoryApiRequest.mockResolvedValueOnce({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'bearer',
    });
    mockGetKFactoryMessageForOwner.mockRejectedValueOnce(
      new Error('PRIVATE_MESSAGE_BODY content failed')
    );
    await expectErrorResponse(await GET(request(url), params()), 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('KFactory message read unavailable');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('PRIVATE_MESSAGE_BODY');
    warn.mockRestore();
  });
});
