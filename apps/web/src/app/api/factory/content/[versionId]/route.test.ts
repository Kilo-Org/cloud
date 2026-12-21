const mockAdmitFactoryApiRequest = jest.fn();
const mockDownloadFactoryContent = jest.fn();

jest.mock('@/lib/factory/api-access', () => ({
  admitFactoryApiRequest: mockAdmitFactoryApiRequest,
}));
jest.mock('@/lib/factory/runtime', () => ({
  downloadFactoryContent: mockDownloadFactoryContent,
}));

const ownerId = 'oauth/factory-owner';
const versionId = '3fc551e5-4674-4258-abc8-3a21a75807ef';

async function download(id = versionId, url = `https://example.com/api/factory/content/${id}`) {
  const { GET } = await import('./route');
  return GET(new Request(url), { params: Promise.resolve({ versionId: id }) });
}

async function expectPrivateEmpty(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect([...response.headers.entries()]).toEqual([['cache-control', 'private, no-store']]);
  expect(await response.text()).toBe('');
}

describe('Factory content download API', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmitFactoryApiRequest.mockResolvedValue({ allowed: true, ownerId });
    mockDownloadFactoryContent.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('streams owned ready content as a private no-store text attachment', async () => {
    const bytes = new TextEncoder().encode('# Private content\n');
    const stream = new Response(bytes).body;
    mockDownloadFactoryContent.mockResolvedValue(stream);

    const response = await download();

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('# Private content\n');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="factory-content.txt"'
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.has('location')).toBe(false);
    expect(response.headers.has('etag')).toBe(false);
    expect(mockDownloadFactoryContent).toHaveBeenCalledWith(ownerId, versionId);
  });

  it('passes the admitted owner even when query identity fields are supplied', async () => {
    mockDownloadFactoryContent.mockResolvedValue(new Response('owned').body);

    const response = await download(
      versionId,
      `https://example.com/api/factory/content/${versionId}?ownerId=oauth%2Fother&userId=other`
    );

    expect(response.status).toBe(200);
    expect(mockDownloadFactoryContent).toHaveBeenCalledWith(ownerId, versionId);
  });

  it.each([404, 503])('returns an admission refusal status %i unchanged', async status => {
    const refusal = new Response(null, {
      status,
      headers: { 'Cache-Control': 'private, no-store' },
    });
    mockAdmitFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });

    const response = await download();

    expect(response).toBe(refusal);
    expect(response.status).toBe(status);
    expect(mockDownloadFactoryContent).not.toHaveBeenCalled();
  });

  it('does not distinguish foreign, legacy, invalid, or missing content', async () => {
    await expectPrivateEmpty(await download(), 404);
    await expectPrivateEmpty(await download('not-a-version'), 404);
    expect(mockDownloadFactoryContent).toHaveBeenCalledTimes(1);
    expect(mockDownloadFactoryContent).toHaveBeenCalledWith(ownerId, versionId);
  });

  it('returns 503 with a fixed warning and no storage details on download failure', async () => {
    mockDownloadFactoryContent.mockRejectedValue(
      new Error('https://private.blob.example/content/key?token=secret private text')
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expectPrivateEmpty(await download(), 503);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Factory content download unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private.blob.example');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('rejects HEAD without admitting or reading content', async () => {
    const { HEAD } = await import('./route');

    const response = HEAD();

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, OPTIONS');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mockAdmitFactoryApiRequest).not.toHaveBeenCalled();
    expect(mockDownloadFactoryContent).not.toHaveBeenCalled();
  });
});

export {};
