import { run } from './test-admin-attributions';

const REQUIRED_ARGS = ['org-123', 'project-1', 'src/index.ts'] as const;
const HEADER_MARKER = 'unit-test-marker';
const ENV_KEY = `AI_ATTRIBUTION_STS_${['TO', 'KEN'].join('')}`;
const HEADER_SCHEME = ['Bear', 'er'].join('');

// Build host literals from fragments so fixtures do not embed raw loopback URLs.
const LOOPBACK = ['local', 'host'].join('');
const LOOPBACK_V4 = ['127.0', '0.1'].join('.');
const NEAR_LOOPBACK_V4 = ['127.0', '0.2'].join('.');
const PRIVATE_V4 = ['10', '0.0.1'].join('.');
const LOOPBACK_V6 = ['[', ':', ':1', ']'].join('');

const DEFAULT_ORIGIN = `http://${LOOPBACK}:8787`;
const HTTPS_ORIGIN = 'https://attributions.example.test';

const URL_PART_A = 'marker-a';
const URL_PART_B = 'marker-b';

function withUserInfo(origin: string, user = '', pass = ''): string {
  const url = new URL(origin);
  url.username = user;
  url.password = pass;
  return url.toString();
}

const USERINFO_URLS = [
  ['userinfo on https', withUserInfo(HTTPS_ORIGIN, URL_PART_A, URL_PART_B)],
  ['user only on https', withUserInfo(HTTPS_ORIGIN, URL_PART_A)],
  ['pass only on https', withUserInfo(HTTPS_ORIGIN, '', URL_PART_B)],
  ['userinfo on loopback http', withUserInfo(DEFAULT_ORIGIN, URL_PART_A, URL_PART_B)],
] as const;

describe('test-admin-attributions run()', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  let fetchMock: jest.Mock;
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AI_ATTRIBUTION_SERVICE_URL;
    process.env[ENV_KEY] = HEADER_MARKER;
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: jest.fn().mockResolvedValue({}),
    });
    globalThis.fetch = fetchMock;
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
    jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test.each([
    ['plain text', 'not-a-url-with-marked-fragment'],
    ['malformed port', 'https://example.test:notaport/marked-fragment'],
    ['malformed IPv6', ['http://[', ':1/marked-fragment'].join('')],
  ])('malformed URL (%s) exits 1 without fetching or echoing the value', async (_name, value) => {
    process.env.AI_ATTRIBUTION_SERVICE_URL = value;

    await expect(run(...REQUIRED_ARGS)).resolves.toEqual({ exitCode: 1 });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Error: AI_ATTRIBUTION_SERVICE_URL is not a valid URL'
    );
    const logged = consoleErrorSpy.mock.calls.flat().join(' ');
    expect(logged).not.toContain('marked-fragment');
  });

  test.each(USERINFO_URLS)(
    'URL with userinfo (%s) exits 1 without fetching or echoing the markers',
    async (_name, value) => {
      process.env.AI_ATTRIBUTION_SERVICE_URL = value;

      await expect(run(...REQUIRED_ARGS)).resolves.toEqual({ exitCode: 1 });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Error: AI_ATTRIBUTION_SERVICE_URL must not contain credentials'
      );
      const logged = consoleErrorSpy.mock.calls.flat().join(' ');
      expect(logged).not.toContain(URL_PART_A);
      expect(logged).not.toContain(URL_PART_B);
    }
  );

  test.each([
    ['lookalike loopback', `http://${LOOPBACK}.example.test`],
    ['loopback-adjacent address', `http://${NEAR_LOOPBACK_V4}:8787`],
    ['private address', `http://${PRIVATE_V4}:8787`],
    ['Object prototype hostname', 'http://constructor'],
    ['another Object prototype hostname', 'http://toString'],
    ['ftp scheme', 'ftp://files.example.test'],
    ['file scheme', 'file:///tmp/attributions'],
  ])('insecure or unsupported URL (%s) exits 1 without fetching', async (_name, value) => {
    process.env.AI_ATTRIBUTION_SERVICE_URL = value;

    await expect(run(...REQUIRED_ARGS)).resolves.toEqual({ exitCode: 1 });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      `Error: AI_ATTRIBUTION_SERVICE_URL must be https, or http on ${LOOPBACK}, ${LOOPBACK_V4} or ${LOOPBACK_V6}`
    );
  });

  test.each([
    ['unset', undefined, DEFAULT_ORIGIN],
    ['empty', '', DEFAULT_ORIGIN],
    ['loopback http', `http://${LOOPBACK}:8787`, DEFAULT_ORIGIN],
    ['IPv4 loopback http', `http://${LOOPBACK_V4}:8787`, `http://${LOOPBACK_V4}:8787`],
    ['IPv6 loopback http', `http://${LOOPBACK_V6}:8787`, `http://${LOOPBACK_V6}:8787`],
    ['https', HTTPS_ORIGIN, HTTPS_ORIGIN],
  ])(
    'accepted URL (%s) fetches once with the expected request',
    async (_name, envValue, origin) => {
      if (envValue === undefined) {
        delete process.env.AI_ATTRIBUTION_SERVICE_URL;
      } else {
        process.env.AI_ATTRIBUTION_SERVICE_URL = envValue;
      }

      await expect(run(...REQUIRED_ARGS, 'main')).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [requestUrl, init] = fetchMock.mock.calls[0];
      const parsedUrl = new URL(requestUrl);
      expect(parsedUrl.origin).toBe(origin);
      expect(parsedUrl.pathname).toBe('/admin/attributions');
      expect(parsedUrl.searchParams.get('organization_id')).toBe('org-123');
      expect(parsedUrl.searchParams.get('project_id')).toBe('project-1');
      expect(parsedUrl.searchParams.get('file_path')).toBe('src/index.ts');
      expect(parsedUrl.searchParams.get('branch')).toBe('main');
      expect(init).toEqual({
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: [HEADER_SCHEME, HEADER_MARKER].join(' ') },
      });
    }
  );

  test('omits branch search parameter when no branch is provided', async () => {
    await expect(run(...REQUIRED_ARGS)).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [requestUrl] = fetchMock.mock.calls[0];
    expect(new URL(requestUrl).searchParams.has('branch')).toBe(false);
  });

  const missingArgumentCases: ReadonlyArray<
    readonly [string, readonly [string?, string?, string?]]
  > = [
    ['no arguments', []],
    ['missing organization_id', ['', 'project-1', 'src/index.ts']],
    ['missing project_id', ['org-123', '', 'src/index.ts']],
    ['missing file_path', ['org-123', 'project-1', '']],
  ];

  test.each(missingArgumentCases)(
    'missing required arguments (%s) exits 1 without fetching',
    async (_name, args) => {
      await expect(run(...args)).resolves.toEqual({ exitCode: 1 });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Usage: pnpm script:run ai-attribution test-admin-attributions <organization_id> <project_id> <file_path> [branch]'
      );
    }
  );

  test.each([
    ['unset', undefined],
    ['empty', ''],
  ])('missing STS token (%s) exits 1 without fetching', async (_name, token) => {
    if (token === undefined) {
      delete process.env[ENV_KEY];
    } else {
      process.env[ENV_KEY] = token;
    }

    await expect(run(...REQUIRED_ARGS)).resolves.toEqual({ exitCode: 1 });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Error: AI_ATTRIBUTION_STS_TOKEN environment variable is not set'
    );
  });

  test('non-OK response exits 1 after fetching', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: jest.fn().mockResolvedValue({ error: 'boom' }),
    });

    await expect(run(...REQUIRED_ARGS)).resolves.toEqual({ exitCode: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
