const mockAdmitKFactoryApiRequest = jest.fn();
const mockDownloadKFactoryContent = jest.fn();
const mockHasKFactoryContentForOwner = jest.fn();

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: mockAdmitKFactoryApiRequest,
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  downloadKFactoryContent: mockDownloadKFactoryContent,
  hasKFactoryContentForOwner: mockHasKFactoryContentForOwner,
}));

const ownerId = 'oauth/kfactory-owner';
const versionId = '3fc551e5-4674-4258-abc8-3a21a75807ef';

async function download(id = versionId, url = `https://example.com/api/kfactory/content/${id}`) {
  const { GET } = await import('./route');
  return GET(new Request(url), { params: Promise.resolve({ versionId: id }) });
}

async function headDownload(
  id = versionId,
  url = `https://example.com/api/kfactory/content/${id}`
) {
  const { HEAD } = await import('./route');
  return HEAD(new Request(url, { method: 'HEAD' }), { params: Promise.resolve({ versionId: id }) });
}

async function expectPrivateEmpty(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect([...response.headers.entries()]).toEqual([['cache-control', 'private, no-store']]);
  expect(await response.text()).toBe('');
}

describe('KFactory content download API', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: true, ownerId });
    mockDownloadKFactoryContent.mockResolvedValue(null);
    mockHasKFactoryContentForOwner.mockResolvedValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('streams owned ready content as a private no-store text attachment', async () => {
    const bytes = new TextEncoder().encode('# Private content\n');
    const stream = new Response(bytes).body;
    mockDownloadKFactoryContent.mockResolvedValue(stream);

    const response = await download();

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('# Private content\n');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="kfactory-content.txt"'
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.has('location')).toBe(false);
    expect(response.headers.has('etag')).toBe(false);
    expect(mockDownloadKFactoryContent).toHaveBeenCalledWith(ownerId, versionId);
  });

  it('passes the admitted owner even when query identity fields are supplied', async () => {
    mockDownloadKFactoryContent.mockResolvedValue(new Response('owned').body);

    const response = await download(
      versionId,
      `https://example.com/api/kfactory/content/${versionId}?ownerId=oauth%2Fother&userId=other`
    );

    expect(response.status).toBe(200);
    expect(mockDownloadKFactoryContent).toHaveBeenCalledWith(ownerId, versionId);
  });

  it.each([404, 503])('returns an admission refusal status %i unchanged', async status => {
    const refusal = new Response(null, {
      status,
      headers: { 'Cache-Control': 'private, no-store' },
    });
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });

    const response = await download();

    expect(response).toBe(refusal);
    expect(response.status).toBe(status);
    expect(mockDownloadKFactoryContent).not.toHaveBeenCalled();
  });

  it('returns GET admission refusals before rejecting a malformed version ID', async () => {
    const refusal = new Response(null, {
      status: 401,
      headers: { 'Cache-Control': 'private, no-store', 'WWW-Authenticate': 'Bearer' },
    });
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });

    const response = await download('not-a-version');

    expect(response).toBe(refusal);
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.text()).toBe('');
    expect(mockAdmitKFactoryApiRequest).toHaveBeenCalledTimes(1);
    expect(mockDownloadKFactoryContent).not.toHaveBeenCalled();
  });

  it('does not distinguish foreign, legacy, invalid, or missing content', async () => {
    await expectPrivateEmpty(await download(), 404);
    await expectPrivateEmpty(await download('not-a-version'), 404);
    expect(mockDownloadKFactoryContent).toHaveBeenCalledTimes(1);
    expect(mockDownloadKFactoryContent).toHaveBeenCalledWith(ownerId, versionId);
  });

  it('returns 503 with a fixed warning and no storage details on download failure', async () => {
    mockDownloadKFactoryContent.mockRejectedValue(
      new Error('https://private.blob.example/content/key?token=secret private text')
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expectPrivateEmpty(await download(), 503);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('KFactory content download unavailable');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private.blob.example');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('returns GET headers with an empty body for HEAD using metadata without opening a stream', async () => {
    mockHasKFactoryContentForOwner.mockResolvedValue(true);

    const response = await headDownload();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="kfactory-content.txt"'
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.has('location')).toBe(false);
    expect(response.headers.has('etag')).toBe(false);
    expect(await response.text()).toBe('');
    expect(mockHasKFactoryContentForOwner).toHaveBeenCalledWith(ownerId, versionId);
    expect(mockDownloadKFactoryContent).not.toHaveBeenCalled();
  });

  it('matches GET admission refusal status and empty-body conventions for HEAD', async () => {
    const refusal = new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'private, no-store' },
    });
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });

    const response = await headDownload();

    await expectPrivateEmpty(response, 404);
    expect(mockHasKFactoryContentForOwner).not.toHaveBeenCalled();
    expect(mockDownloadKFactoryContent).not.toHaveBeenCalled();
  });

  it('returns HEAD admission refusals with refusal headers before rejecting a malformed version ID', async () => {
    const refusal = new Response(null, {
      status: 503,
      headers: { 'Cache-Control': 'private, no-store', 'Retry-After': '30' },
    });
    mockAdmitKFactoryApiRequest.mockResolvedValue({ allowed: false, response: refusal });

    const response = await headDownload('not-a-version');

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('retry-after')).toBe('30');
    expect(await response.text()).toBe('');
    expect(mockAdmitKFactoryApiRequest).toHaveBeenCalledTimes(1);
    expect(mockHasKFactoryContentForOwner).not.toHaveBeenCalled();
    expect(mockDownloadKFactoryContent).not.toHaveBeenCalled();
  });

  it.each(['not-a-version', versionId])(
    'matches GET 404 for HEAD with version %s when content is unavailable',
    async id => {
      const response = await headDownload(id);
      await expectPrivateEmpty(response, 404);
      expect(mockDownloadKFactoryContent).not.toHaveBeenCalled();
      expect(mockHasKFactoryContentForOwner).toHaveBeenCalledTimes(id === versionId ? 1 : 0);
    }
  );

  it('returns 503 with a fixed warning and no storage details on HEAD failure', async () => {
    mockHasKFactoryContentForOwner.mockRejectedValue(new Error('private.blob.example secret'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expectPrivateEmpty(await headDownload(), 503);

    expect(warn).toHaveBeenCalledWith('KFactory content download unavailable');
    expect(mockDownloadKFactoryContent).not.toHaveBeenCalled();
  });
});

export {};
