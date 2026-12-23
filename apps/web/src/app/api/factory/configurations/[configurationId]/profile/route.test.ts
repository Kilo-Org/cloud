const mockAdmitFactoryApiRequest = jest.fn();
const mockBindFactoryConfigurationProfileForOwner = jest.fn();

jest.mock('@/lib/factory/api-access', () => ({
  admitFactoryApiRequest: mockAdmitFactoryApiRequest,
}));
jest.mock('@/lib/factory/runtime', () => ({
  bindFactoryConfigurationProfileForOwner: mockBindFactoryConfigurationProfileForOwner,
}));

const ownerId = 'github-owner';
const configurationId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const profileId = 'a9d3f58e-2a4c-4f3d-9e71-6a6afc1c1b21';
const createdAt = '2026-12-22T00:00:00.000Z';
const updatedAt = '2026-12-22T00:01:00.000Z';
const binding = {
  configurationId,
  profile: { id: profileId, name: 'Factory profile', created: true },
  status: 'connected',
  createdAt,
  updatedAt,
};
const params = { params: Promise.resolve({ configurationId }) };

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://example.com/api/factory/configurations/${configurationId}/profile`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'bind-key',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function profileRoute() {
  return import('@/app/api/factory/configurations/[configurationId]/profile/route');
}

async function expectErrorResponse(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  await expect(response.json()).resolves.toEqual({ error });
}

describe('Factory configuration profile route', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmitFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      credential: 'bearer',
    });
  });

  it('rejects HEAD without admitting', async () => {
    const { HEAD } = await profileRoute();
    const response = HEAD();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, OPTIONS');
    expect(mockAdmitFactoryApiRequest).not.toHaveBeenCalled();
  });

  it('passes admission refusals through unchanged', async () => {
    const refusal = new Response(null, { status: 404 });
    mockAdmitFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });
    const { POST } = await profileRoute();
    await expect(POST(jsonRequest({ create: { name: 'Factory profile' } }), params)).resolves.toBe(
      refusal
    );
    expect(mockBindFactoryConfigurationProfileForOwner).not.toHaveBeenCalled();
  });

  it('requires browser write proof for browser credentials', async () => {
    mockAdmitFactoryApiRequest.mockResolvedValue({
      allowed: true,
      ownerId,
      credential: 'browser',
    });
    const { POST } = await profileRoute();
    await expectErrorResponse(
      await POST(
        jsonRequest({ create: { name: 'Factory profile' } }, { origin: 'https://evil.example' }),
        params
      ),
      403,
      'cross_origin_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest(
          { create: { name: 'Factory profile' } },
          { origin: 'http://localhost:3000', 'content-type': 'text/plain' }
        ),
        params
      ),
      415,
      'unsupported_media_type'
    );
    mockBindFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: binding,
    });
    const allowed = await POST(
      jsonRequest({ create: { name: 'Factory profile' } }, { origin: 'http://localhost:3000' }),
      params
    );
    expect(allowed.status).toBe(201);
  });

  it('validates configuration ids, keys, bodies and payload limits', async () => {
    const { POST } = await profileRoute();
    await expectErrorResponse(
      await POST(jsonRequest({ create: { name: 'Factory profile' } }), {
        params: Promise.resolve({ configurationId: 'not-a-uuid' }),
      }),
      404,
      'not_found'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest({ create: { name: 'Factory profile' } }, { 'idempotency-key': '' }),
        params
      ),
      400,
      'invalid_idempotency_key'
    );
    await expectErrorResponse(
      await POST(jsonRequest({ create: { name: '' } }), params),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(jsonRequest({ create: { name: 'x' }, connect: { profileId } }), params),
      400,
      'invalid_request'
    );
    await expectErrorResponse(
      await POST(
        jsonRequest({ create: { name: 'x' } }, { 'content-length': String(2 * 1024 * 1024 + 1) }),
        params
      ),
      413,
      'payload_too_large'
    );
    expect(mockBindFactoryConfigurationProfileForOwner).not.toHaveBeenCalled();
  });

  it('creates, connects and replays with the expected statuses', async () => {
    const { POST } = await profileRoute();
    mockBindFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'applied',
      response: binding,
    });
    const created = await POST(jsonRequest({ create: { name: 'Factory profile' } }), params);
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toEqual(binding);
    expect(mockBindFactoryConfigurationProfileForOwner).toHaveBeenCalledWith(
      ownerId,
      configurationId,
      {
        idempotencyKey: 'bind-key',
        choice: { create: { name: 'Factory profile' } },
      }
    );

    mockBindFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
      status: 'replayed',
      response: { ...binding, profile: { ...binding.profile, created: false } },
    });
    const replayed = await POST(jsonRequest({ connect: { profileId } }), params);
    expect(replayed.status).toBe(200);
  });

  it('maps every binding refusal and storage failure to fixed responses', async () => {
    const { POST } = await profileRoute();
    const cases: Array<[string, number, string]> = [
      ['not_found', 404, 'not_found'],
      ['configuration_already_bound', 409, 'configuration_already_bound'],
      ['profile_already_bound', 409, 'profile_already_bound'],
      ['profile_not_personal', 409, 'profile_not_personal'],
      ['profile_name_conflict', 409, 'profile_name_conflict'],
      ['profile_limit_reached', 409, 'profile_limit_reached'],
      ['idempotency_conflict', 409, 'idempotency_conflict'],
      ['unavailable', 503, 'unavailable'],
    ];
    for (const [error, status, expectedError] of cases) {
      mockBindFactoryConfigurationProfileForOwner.mockResolvedValueOnce({
        status: 'error',
        error,
      });
      await expectErrorResponse(
        await POST(jsonRequest({ create: { name: 'Factory profile' } }), params),
        status,
        expectedError
      );
    }

    mockBindFactoryConfigurationProfileForOwner.mockRejectedValueOnce(new Error('secret detail'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expectErrorResponse(
      await POST(jsonRequest({ create: { name: 'Factory profile' } }), params),
      503,
      'unavailable'
    );
    expect(warn).toHaveBeenCalledWith('Factory profile binding unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});

export {};
