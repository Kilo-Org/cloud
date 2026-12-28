const mockAdmitKFactoryApiRequest = jest.fn();
const mockDownloadKFactoryInstruction = jest.fn();

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: mockAdmitKFactoryApiRequest,
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  downloadKFactoryInstruction: mockDownloadKFactoryInstruction,
}));

const user = { id: 'oauth/kfactory-user', is_admin: true };
const ownerId = `user:${user.id}`;
const versionId = '3fc551e5-4674-4258-abc8-3a21a75807ef';
const noStore = { 'Cache-Control': 'private, no-store' };

function allowedAdmission() {
  return {
    allowed: true,
    actorUserId: user.id,
    ownerId,
    workspace: { kind: 'personal', ownerId, organizationId: null },
    credential: 'browser',
  };
}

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
    mockAdmitKFactoryApiRequest.mockResolvedValue(allowedAdmission());
    mockDownloadKFactoryInstruction.mockResolvedValue(null);
  });

  it('requires browser-only admission and streams a ready version as a private attachment', async () => {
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
    expect(mockAdmitKFactoryApiRequest).toHaveBeenCalledWith(expect.any(Request), {
      browserOnly: true,
    });
    expect(mockDownloadKFactoryInstruction).toHaveBeenCalledWith(ownerId, versionId);
    expect(mockAdmitKFactoryApiRequest.mock.invocationCallOrder[0]).toBeLessThan(
      mockDownloadKFactoryInstruction.mock.invocationCallOrder[0]
    );
  });

  it('returns the admission refusal without checking the version or reading content', async () => {
    const refusal = new Response(null, { status: 404, headers: noStore });
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });

    const response = await download('not-a-version');

    expect(response).toBe(refusal);
    expect(mockDownloadKFactoryInstruction).not.toHaveBeenCalled();
  });

  it('does not distinguish missing and malformed versions and never downloads a malformed id', async () => {
    await expectPrivateEmpty(await download(), 404);
    expect(mockDownloadKFactoryInstruction).toHaveBeenCalledTimes(1);
    expect(mockDownloadKFactoryInstruction).toHaveBeenCalledWith(ownerId, versionId);

    await expectPrivateEmpty(await download(`instructions/${versionId}`), 404);
    expect(mockDownloadKFactoryInstruction).toHaveBeenCalledTimes(1);
  });

  it('returns 503 without storage details for failed download checks', async () => {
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
    expect(mockAdmitKFactoryApiRequest).not.toHaveBeenCalled();
    expect(mockDownloadKFactoryInstruction).not.toHaveBeenCalled();
  });
});

export {};
