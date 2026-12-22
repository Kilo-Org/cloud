const mockGetUserFromAuth = jest.fn();
const mockGetFactoryAccess = jest.fn();
const mockDownloadFactoryInstruction = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: mockGetUserFromAuth }));
jest.mock('@/lib/factory/runtime', () => ({
  getFactoryAccess: mockGetFactoryAccess,
  downloadFactoryInstruction: mockDownloadFactoryInstruction,
}));

const user = { id: 'oauth/factory-user', is_admin: true };
const versionId = '3fc551e5-4674-4258-abc8-3a21a75807ef';

async function download(id = versionId) {
  const { GET } = await import('./route');
  const request = new Request(
    `https://example.com/api/factory/instructions/${encodeURIComponent(id)}`
  );
  return GET(request, { params: Promise.resolve({ versionId: id }) });
}

async function expectPrivateEmpty(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect([...response.headers.entries()]).toEqual([['cache-control', 'private, no-store']]);
  expect(await response.text()).toBe('');
}

describe('Factory instruction download', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'session',
      authFailedResponse: null,
    });
    mockGetFactoryAccess.mockResolvedValue('allowed');
    mockDownloadFactoryInstruction.mockResolvedValue(null);
  });

  it.each(['session', 'uts_session'])(
    'streams a ready version as a private attachment for %s',
    async credential => {
      mockGetUserFromAuth.mockResolvedValue({ user, credential, authFailedResponse: null });
      const bytes = Uint8Array.of(1, 2, 255);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      mockDownloadFactoryInstruction.mockResolvedValue(stream);

      const response = await download();

      expect(response.status).toBe(200);
      expect(response.body).toBe(stream);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="factory-instructions.txt"'
      );
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.has('location')).toBe(false);
      expect(response.headers.has('etag')).toBe(false);
      expect(mockGetFactoryAccess).toHaveBeenCalledWith(user.id);
      expect(mockDownloadFactoryInstruction).toHaveBeenCalledWith(user.id, versionId);
      expect(mockGetFactoryAccess.mock.invocationCallOrder[0]).toBeLessThan(
        mockDownloadFactoryInstruction.mock.invocationCallOrder[0]
      );
    }
  );

  it.each(['human_bearer', 'delegated_workload', 'service_assertion', undefined])(
    'does not check Factory access or read content for %s',
    async credential => {
      mockGetUserFromAuth.mockResolvedValue({ user, credential, authFailedResponse: null });

      await expectPrivateEmpty(await download(), 404);
      expect(mockGetFactoryAccess).not.toHaveBeenCalled();
      expect(mockDownloadFactoryInstruction).not.toHaveBeenCalled();
    }
  );

  it.each([401, 403, 503])(
    'keeps the auth refusal status %i and its retry metadata',
    async status => {
      const authResponse = Response.json(
        { error: 'Auth refusal' },
        {
          status,
          headers: status === 503 ? { 'Retry-After': '7' } : {},
        }
      );
      mockGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: authResponse });

      const response = await download('not-a-version');

      expect(response).toBe(authResponse);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('retry-after')).toBe(status === 503 ? '7' : null);
      expect(await response.json()).toEqual({ error: 'Auth refusal' });
      expect(mockGetFactoryAccess).not.toHaveBeenCalled();
      expect(mockDownloadFactoryInstruction).not.toHaveBeenCalled();
    }
  );

  it('does not distinguish denied, malformed, and missing versions', async () => {
    mockGetFactoryAccess.mockResolvedValueOnce('denied');
    await expectPrivateEmpty(await download(), 404);
    await expectPrivateEmpty(await download(`instructions/${versionId}`), 404);
    expect(mockDownloadFactoryInstruction).not.toHaveBeenCalled();

    await expectPrivateEmpty(await download(), 404);
    expect(mockDownloadFactoryInstruction).toHaveBeenCalledTimes(1);
  });

  it('returns 503 without storage details for failed access and download checks', async () => {
    mockGetFactoryAccess.mockResolvedValueOnce('unavailable');
    await expectPrivateEmpty(await download(), 503);
    expect(mockDownloadFactoryInstruction).not.toHaveBeenCalled();

    mockDownloadFactoryInstruction.mockRejectedValueOnce(new Error('Private storage error'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expectPrivateEmpty(await download(), 503);
      expect(warn).toHaveBeenCalledWith('Factory instruction download unavailable');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not read instruction content using Next.js automatic HEAD handling', async () => {
    const { HEAD } = await import('./route');

    expect(HEAD().status).toBe(405);
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockDownloadFactoryInstruction).not.toHaveBeenCalled();
  });
});

export {};
