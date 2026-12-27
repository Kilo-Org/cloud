const mockAdmitKFactoryApiRequest = jest.fn();
const mockPublishKFactoryConfigurationProfileForOwner = jest.fn();

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: mockAdmitKFactoryApiRequest,
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  publishKFactoryConfigurationProfileForOwner: mockPublishKFactoryConfigurationProfileForOwner,
}));

const ownerId = 'github-owner';
const actorUserId = 'github-actor';
const configurationId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const revisionId = 'f4f3d7a7-0c0a-4b78-b709-1d1afca32f7a';
const profileId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const instructionId = '6f1a4f5e-2e75-4c70-9f3e-7f9a23b1c4d2';
const skillId = '0a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';
const confirmedAt = '2026-12-22T00:02:00.000Z';
const confirmed = {
  configurationId,
  revisionId,
  profileId,
  status: 'confirmed',
  items: [
    { kind: 'instruction', name: 'factory-prompt', id: instructionId },
    { kind: 'skill', name: 'planning', id: skillId },
  ],
  confirmedRevisionId: revisionId,
  confirmedAt,
  issues: [],
};
const partial = {
  ...confirmed,
  status: 'partial',
  confirmedRevisionId: null,
  confirmedAt: null,
  issues: [{ kind: 'skill', name: 'planning', reason: 'readback_mismatch' }],
};
const params = { params: Promise.resolve({ configurationId }) };

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://example.com/api/kfactory/configurations/${configurationId}/publish`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'publish-key',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function publishRoute() {
  return import('@/app/api/kfactory/configurations/[configurationId]/publish/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

describe('KFactory configuration publish route', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmitKFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'bearer',
    });
  });

  it('rejects HEAD without admitting', async () => {
    const { HEAD } = await publishRoute();
    const response = HEAD();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, OPTIONS');
    expect(mockAdmitKFactoryApiRequest).not.toHaveBeenCalled();
  });

  it('passes admission refusals through unchanged', async () => {
    const refusal = new Response(null, { status: 404 });
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });
    const { POST } = await publishRoute();
    await expect(POST(jsonRequest({ revisionId }), params)).resolves.toBe(refusal);
    expect(mockPublishKFactoryConfigurationProfileForOwner).not.toHaveBeenCalled();
  });

  it('requires browser write proof for browser credentials', async () => {
    mockAdmitKFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      actorUserId,
      credential: 'browser',
    });
    const { POST } = await publishRoute();
    await expectErrorResponse(
      await POST(jsonRequest({ revisionId }, { origin: 'https://evil.example' }), params),
      403,
      'cross_origin_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(
          { revisionId },
          { origin: 'http://localhost:3000', 'content-type': 'text/plain' }
        ),
        params
      ),
      415,
      'unsupported_media_type'
    );
    mockPublishKFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: confirmed,
    });
    const allowed = await POST(
      jsonRequest({ revisionId }, { origin: 'http://localhost:3000' }),
      params
    );
    expect(allowed.status).toBe(200);
  });

  it('validates configuration ids, keys, bodies and payload limits', async () => {
    const { POST } = await publishRoute();
    await expectErrorResponse(
      await POST(jsonRequest({ revisionId }), {
        params: Promise.resolve({ configurationId: 'bad' }),
      }),
      404,
      'not_found'
    );
    await expectErrorResponse(
      await POST(jsonRequest({ revisionId }, { 'idempotency-key': 'has space' }), params),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await POST(jsonRequest({ revisionId: 'bad' }), params),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(jsonRequest({ revisionId, extra: true }), params),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest({ revisionId }, { 'content-length': String(2 * 1024 * 1024 + 1) }),
        params
      ),
      413,
      'payload_too_large'
    );
    expect(mockPublishKFactoryConfigurationProfileForOwner).not.toHaveBeenCalled();
  });

  it('returns confirmed and partial publication results', async () => {
    const { POST } = await publishRoute();
    mockPublishKFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: confirmed,
    });
    const published = await POST(jsonRequest({ revisionId }), params);
    expect(published.status).toBe(200);
    await expect(published.json()).resolves.toEqual(confirmed);
    expect(mockPublishKFactoryConfigurationProfileForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      configurationId,
      { idempotencyKey: 'publish-key', revisionId }
    );

    mockPublishKFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'replayed',
      response: confirmed,
    });
    const replayed = await POST(jsonRequest({ revisionId }), params);
    expect(replayed.status).toBe(200);
    await expect(replayed.json()).resolves.toEqual(confirmed);

    mockPublishKFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'partial',
      response: partial,
    });
    const partialResponse = await POST(jsonRequest({ revisionId }), params);
    expect(partialResponse.status).toBe(200);
    await expect(partialResponse.json()).resolves.toEqual(partial);
  });

  it('maps publication errors and structured conflicts without leaking details', async () => {
    const { POST } = await publishRoute();
    const simpleCases: Array<[string, number, string]> = [
      ['not_found', 404, 'not_found'],
      ['profile_not_bound', 409, 'profile_not_bound'],
      ['profile_deleted', 409, 'profile_deleted'],
      ['profile_limit_reached', 409, 'profile_limit_reached'],
      ['idempotency_conflict', 409, 'idempotency_conflict'],
    ];
    for (const [code, status, expectedError] of simpleCases) {
      mockPublishKFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
        status: 'error',
        error: { code },
      });
      await expectErrorResponse(
        await POST(jsonRequest({ revisionId }), params),
        status,
        expectedError
      );
    }

    mockPublishKFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'error',
      error: { code: 'reconciliation_required', revisionId: profileId },
    });
    const reconciliation = await POST(jsonRequest({ revisionId }), params);
    expect(reconciliation.status).toBe(409);
    await expect(reconciliation.json()).resolves.toEqual({
      error: 'reconciliation_required',
      revisionId: profileId,
    });

    for (const code of ['name_collision', 'outside_edit'] as const) {
      const conflicts = [{ kind: 'skill', name: 'planning', reason: 'modified' }];
      mockPublishKFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
        status: 'error',
        error: { code, conflicts },
      });
      const response = await POST(jsonRequest({ revisionId }), params);
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: code, conflicts });
    }

    mockPublishKFactoryConfigurationProfileForOwner.mockRejectedValueOnce(
      new Error('secret detail')
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expectErrorResponse(await POST(jsonRequest({ revisionId }), params), 503, 'unavailable');
    expect(warn).toHaveBeenCalledWith('KFactory profile publication unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});

export {};
