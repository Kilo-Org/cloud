const mockGetUserFromAuth = jest.fn();
const mockGetKFactoryAccess = jest.fn();
const mockDownloadKFactoryInstruction = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: mockGetUserFromAuth }));
jest.mock('@/lib/kfactory/runtime', () => ({
  getKFactoryAccess: mockGetKFactoryAccess,
  downloadKFactoryInstruction: mockDownloadKFactoryInstruction,
}));

const user = { id: 'oauth/kfactory-user', is_admin: true };
const versionId = '3fc551e5-4674-4258-abc8-3a21a75807ef';

async function download(id = versionId) {
  const { GET } = await import('./route');
  const request = new Request(
    `https://example.com/api/kfactory/instructions/${encodeURIComponent(id)}`
  );
  return GET(request, { params: Promise.resolve({ versionId: id }) });
}

async function expectPrivateEmpty(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect([...response.headers.entries()]).toEqual([['cache-control', 'private, no-store']]);
  expect(await response.text()).toBe('');
}

describe('KFactory instruction download', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetUserFromAuth.mockResolvedValue({
      user,
      credential: 'session',
      authFailedResponse: null,
    });
    mockGetKFactoryAccess.mockResolvedValue('allowed');
    mockDownloadKFactoryInstruction.mockResolvedValue(null);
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
      mockDownloadKFactoryInstruction.mockResolvedValue(stream);

      const response = await download();

      expect(response.status).toBe(200);
      expect(response.body).toBe(stream);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="kfactory-instructions.txt"'
      );
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.has('location')).toBe(false);
      expect(response.headers.has('etag')).toBe(false);
      expect(mockGetKFactoryAccess).toHaveBeenCalledWith(user.id);
      expect(mockDownloadKFactoryInstruction).toHaveBeenCalledWith(user.id, versionId);
      expect(mockGetKFactoryAccess.mock.invocationCallOrder[0]).toBeLessThan(
        mockDownloadKFactoryInstruction.mock.invocationCallOrder[0]
      );
    }
  );

  it.each(['human_bearer', 'delegated_workload', 'service_assertion', undefined])(
    'does not check KFactory access or read content for %s',
    async credential => {
      mockGetUserFromAuth.mockResolvedValue({ user, credential, authFailedResponse: null });

      await expectPrivateEmpty(await download(), 404);
      expect(mockGetKFactoryAccess).not.toHaveBeenCalled();
      expect(mockDownloadKFactoryInstruction).not.toHaveBeenCalled();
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
      expect(mockGetKFactoryAccess).not.toHaveBeenCalled();
      expect(mockDownloadKFactoryInstruction).not.toHaveBeenCalled();
    }
  );

  it('does not distinguish denied, malformed, and missing versions', async () => {
    mockGetKFactoryAccess.mockResolvedValueOnce('denied');
    await expectPrivateEmpty(await download(), 404);
    await expectPrivateEmpty(await download(`instructions/${versionId}`), 404);
    expect(mockDownloadKFactoryInstruction).not.toHaveBeenCalled();

    await expectPrivateEmpty(await download(), 404);
    expect(mockDownloadKFactoryInstruction).toHaveBeenCalledTimes(1);
  });

  it('returns 503 without storage details for failed access and download checks', async () => {
    mockGetKFactoryAccess.mockResolvedValueOnce('unavailable');
    await expectPrivateEmpty(await download(), 503);
    expect(mockDownloadKFactoryInstruction).not.toHaveBeenCalled();

    mockDownloadKFactoryInstruction.mockRejectedValueOnce(new Error('Private storage error'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expectPrivateEmpty(await download(), 503);
      expect(warn).toHaveBeenCalledWith('KFactory instruction download unavailable');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not read instruction content using Next.js automatic HEAD handling', async () => {
    const { HEAD } = await import('./route');

    expect(HEAD().status).toBe(405);
    expect(mockGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockDownloadKFactoryInstruction).not.toHaveBeenCalled();
  });
});

export {};
