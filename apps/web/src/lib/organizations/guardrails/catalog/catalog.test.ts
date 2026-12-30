import {
  adaptKiloMarketplaceYaml,
  fetchKiloMarketplaceMcps,
  invalidateKiloMarketplaceCache,
} from './kilo-marketplace';
import {
  MCP_REGISTRY_NOT_FOUND_CACHE_TTL_MS,
  MCP_REGISTRY_SERVER_CACHE_MAX_SIZE,
  MCP_REGISTRY_SERVER_CACHE_TTL_MS,
  adaptMcpRegistryList,
  getMcpRegistryServer,
  invalidateMcpRegistryServerCache,
} from './mcp-registry';
import { normalizeHomepageUrl } from './types';

const KILO_YAML = `
items:
  - id: apify
    name: Apify
    description: Actors
    author: Apify
    url: https://apify.com
    content:
      - name: Local
        content: |
          {
            "command": "npx",
            "args": ["-y", "@apify/actors-mcp-server"],
            "env": { "APIFY_TOKEN": "{{APIFY_TOKEN}}" }
          }
      - name: Remote
        content: |
          {
            "type": "streamable-http",
            "url": "https://mcp.apify.com/"
          }
      - name: Remote duplicate
        content: |
          {
            "type": "sse",
            "url": "https://mcp.apify.com"
          }
  - id: mixed
    name: Mixed
    description: Mixed variants
    content:
      - name: Docker
        content: |
          { "command": "docker", "args": ["run", "-i", "--rm", "mcp/brave-search"] }
      - name: Path
        content: |
          { "command": "{{INSTALL_DIR}}/server", "args": [] }
      - name: Tenant
        content: |
          { "type": "streamable-http", "url": "https://{{TENANT}}.example.com/mcp" }
      - name: uvx
        content: |
          { "command": "uvx", "args": ["pkg==1.2.3"] }
      - name: local form
        content: |
          { "type": "local", "command": ["npx", "-y", "pkg-two"] }
  - name: missing id
`;

describe('adaptKiloMarketplaceYaml', () => {
  const items = adaptKiloMarketplaceYaml(KILO_YAML);

  it('skips malformed items', () => {
    expect(items.map(item => item.sourceId)).toEqual(['apify', 'mixed']);
  });

  it('normalizes eligible variants and dedupes by identity', () => {
    const apify = items[0];
    expect(apify.variants).toEqual([
      {
        eligible: true,
        label: 'Local',
        identityKey: 'npm:@apify/actors-mcp-server',
        target: { kind: 'package', ecosystem: 'npm', identifier: '@apify/actors-mcp-server' },
        versionSpecHint: null,
      },
      {
        eligible: true,
        label: 'Remote',
        identityKey: 'remote:https://mcp.apify.com',
        target: { kind: 'remote', url: 'https://mcp.apify.com' },
        versionSpecHint: null,
      },
    ]);
  });

  it('marks unsupported variants ineligible with a reason', () => {
    const [docker, path, tenant, uvx, localForm] = items[1].variants;
    expect(docker).toMatchObject({ eligible: false, label: 'Docker' });
    expect(path).toMatchObject({ eligible: false, label: 'Path' });
    expect(tenant).toMatchObject({ eligible: false, label: 'Tenant' });
    expect(uvx).toMatchObject({
      eligible: true,
      identityKey: 'pypi:pkg',
      versionSpecHint: '>=1.2.3',
    });
    expect(localForm).toMatchObject({ eligible: true, identityKey: 'npm:pkg-two' });
  });

  it('rejects a file with the wrong shape', () => {
    expect(() => adaptKiloMarketplaceYaml('foo: bar')).toThrow();
  });

  it('rejects empty and comment-only documents', () => {
    expect(() => adaptKiloMarketplaceYaml('')).toThrow(
      'The Kilo marketplace file has an unexpected shape.'
    );
    expect(() => adaptKiloMarketplaceYaml('# no items yet\n')).toThrow(
      'The Kilo marketplace file has an unexpected shape.'
    );
  });
});

describe('adaptMcpRegistryList', () => {
  const page = adaptMcpRegistryList({
    servers: [
      {
        server: {
          name: 'io.example/server',
          title: 'Example',
          description: 'An example',
          repository: { url: 'https://github.com/example/server' },
          remotes: [{ type: 'streamable-http', url: 'https://sh.example.com/mcp' }],
          packages: [
            {
              registryType: 'npm',
              identifier: '@example/server',
              version: '1.2.0',
              transport: { type: 'stdio' },
            },
            {
              registryType: 'pypi',
              identifier: 'example-server',
              version: '1.2.0',
              transport: { type: 'stdio' },
            },
            { registryType: 'oci', identifier: 'ghcr.io/example/server:1.2.0' },
            { registryType: 'npm', identifier: 'http-pkg', transport: { type: 'streamable-http' } },
            { registryType: 'npm', identifier: 'untagged-pkg', version: '2nightly' },
            { registryType: 'npm', identifier: 'built-pkg', version: '1.2.3+build.5' },
          ],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
      },
      {
        server: { name: 'io.example/old', remotes: [] },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated' } },
      },
      {
        server: {
          name: 'io.example/templated',
          remotes: [{ type: 'sse', url: 'https://{t}.example.com' }],
        },
      },
      { nonsense: true },
    ],
    metadata: { nextCursor: 'io.example/templated:1.0.0' },
  });

  it('keeps active servers and drops malformed or inactive entries', () => {
    expect(page.items.map(item => item.sourceId)).toEqual([
      'io.example/server',
      'io.example/templated',
    ]);
    expect(page.nextCursor).toBe('io.example/templated:1.0.0');
  });

  it('maps remotes and npm/pypi packages, and flags the rest', () => {
    const [remote, npm, pypi, oci, httpPackage, tagLike, built] = page.items[0].variants;
    expect(remote).toMatchObject({
      eligible: true,
      identityKey: 'remote:https://sh.example.com/mcp',
    });
    expect(npm).toMatchObject({
      eligible: true,
      identityKey: 'npm:@example/server',
      versionSpecHint: '>=1.2.0',
    });
    expect(pypi).toMatchObject({ eligible: true, identityKey: 'pypi:example-server' });
    expect(oci).toMatchObject({ eligible: false });
    expect(httpPackage).toMatchObject({ eligible: false });
    expect(tagLike).toMatchObject({ eligible: true, versionSpecHint: null });
    expect(built).toMatchObject({ eligible: true, versionSpecHint: '>=1.2.3' });
    expect(page.items[0].name).toBe('Example');
    expect(page.items[0].homepageUrl).toBe('https://github.com/example/server');
  });

  it('flags templated remote URLs', () => {
    expect(page.items[1].variants[0]).toMatchObject({ eligible: false });
  });
});

describe('normalizeHomepageUrl', () => {
  it('keeps canonical http and https URLs', () => {
    expect(normalizeHomepageUrl('https://example.com')).toBe('https://example.com/');
    expect(normalizeHomepageUrl('http://example.com/docs')).toBe('http://example.com/docs');
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:user@example.com',
    'vscode://extension/name',
    '/relative/path',
    '',
    '   ',
    'not a url',
    'https://user:pass@example.com',
    'https://user@example.com',
  ])('rejects unsafe or invalid URL %j', value => {
    expect(normalizeHomepageUrl(value)).toBeNull();
  });
});

describe('catalog homepage URL validation', () => {
  it('drops unsafe marketplace homepage URLs', () => {
    const [item] = adaptKiloMarketplaceYaml(`
items:
  - id: evil
    name: Evil
    url: javascript:alert(1)
    content: []
`);
    expect(item.homepageUrl).toBeNull();
  });

  it('falls back from an unsafe registry websiteUrl to a valid repository URL', () => {
    const page = adaptMcpRegistryList({
      servers: [
        {
          server: {
            name: 'io.example/fallback',
            websiteUrl: 'javascript:alert(1)',
            repository: { url: 'https://github.com/example/fallback' },
          },
        },
      ],
    });
    expect(page.items[0].homepageUrl).toBe('https://github.com/example/fallback');
  });

  it('normalizes unsafe registry websiteUrl and repository URL to null', () => {
    const page = adaptMcpRegistryList({
      servers: [
        {
          server: {
            name: 'io.example/unsafe',
            websiteUrl: 'data:text/html,hi',
            repository: { url: 'https://user:pass@example.com' },
          },
        },
      ],
    });
    expect(page.items[0].homepageUrl).toBeNull();
  });
});

describe('fetchKiloMarketplaceMcps', () => {
  const CACHE_TTL_MS = 60 * 60 * 1000;

  beforeEach(() => {
    jest.restoreAllMocks();
    invalidateKiloMarketplaceCache();
  });

  afterEach(() => {
    invalidateKiloMarketplaceCache();
  });

  it('caches the adapted catalog across calls', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(KILO_YAML));

    const first = await fetchKiloMarketplaceMcps();
    const second = await fetchKiloMarketplaceMcps();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(second.map(item => item.sourceId)).toEqual(['apify', 'mixed']);
  });

  it('coalesces concurrent cold requests onto a single fetch', async () => {
    let resolveFetch!: (response: Response) => void;
    const pendingResponse = new Promise<Response>(resolve => {
      resolveFetch = resolve;
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockReturnValue(pendingResponse);

    const first = fetchKiloMarketplaceMcps();
    const second = fetchKiloMarketplaceMcps();
    const third = fetchKiloMarketplaceMcps();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(new Response(KILO_YAML));
    const [firstItems, secondItems, thirdItems] = await Promise.all([first, second, third]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(firstItems).toBe(secondItems);
    expect(secondItems).toBe(thirdItems);
  });

  it('refetches after the cache TTL elapses', async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(KILO_YAML));

    const first = await fetchKiloMarketplaceMcps();
    now += CACHE_TTL_MS - 1;
    const cached = await fetchKiloMarketplaceMcps();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached).toBe(first);

    now += 1;
    const refreshed = await fetchKiloMarketplaceMcps();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshed).not.toBe(first);
    expect(refreshed).toEqual(first);
  });

  it('does not cache non-OK responses and retries on the next call', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(KILO_YAML));

    await expect(fetchKiloMarketplaceMcps()).rejects.toThrow(
      'The Kilo marketplace responded with 503.'
    );
    const items = await fetchKiloMarketplaceMcps();

    expect(items.map(item => item.sourceId)).toEqual(['apify', 'mixed']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache validation failures and retries on the next call', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('foo: bar'))
      .mockResolvedValueOnce(new Response(KILO_YAML));

    await expect(fetchKiloMarketplaceMcps()).rejects.toThrow(
      'The Kilo marketplace file has an unexpected shape.'
    );
    await fetchKiloMarketplaceMcps();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache fetch failures and retries on the next call', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'))
      .mockResolvedValueOnce(new Response(KILO_YAML));

    await expect(fetchKiloMarketplaceMcps()).rejects.toThrow(
      'The operation was aborted due to timeout'
    );
    await fetchKiloMarketplaceMcps();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('invalidating the cache forces a fresh fetch', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(KILO_YAML));

    const first = await fetchKiloMarketplaceMcps();
    invalidateKiloMarketplaceCache();
    const second = await fetchKiloMarketplaceMcps();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  it('does not let a pre-invalidation in-flight request repopulate the cache', async () => {
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    const firstResponse = new Promise<Response>(resolve => {
      resolveFirst = resolve;
    });
    const secondResponse = new Promise<Response>(resolve => {
      resolveSecond = resolve;
    });
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => firstResponse)
      .mockImplementationOnce(() => secondResponse);

    const firstRequest = fetchKiloMarketplaceMcps();
    invalidateKiloMarketplaceCache();
    const secondRequest = fetchKiloMarketplaceMcps();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveSecond(new Response(KILO_YAML));
    const second = await secondRequest;
    resolveFirst(
      new Response(`
items:
  - id: stale
    name: Stale
    content: []
`)
    );
    const first = await firstRequest;
    expect(first.map(item => item.sourceId)).toEqual(['stale']);
    expect(second.map(item => item.sourceId)).toEqual(['apify', 'mixed']);

    const cached = await fetchKiloMarketplaceMcps();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cached).toBe(second);
  });
});

describe('getMcpRegistryServer', () => {
  const serverEntry = (name: string, title = name) => ({
    server: { name, title },
    _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } },
  });
  const serverResponse = (name: string, title = name) =>
    new Response(JSON.stringify(serverEntry(name, title)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  beforeEach(() => {
    jest.restoreAllMocks();
    invalidateMcpRegistryServerCache();
  });

  afterEach(() => {
    invalidateMcpRegistryServerCache();
  });

  it('caches a server item across calls', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(serverResponse('io.example/server', 'Example'));

    const first = await getMcpRegistryServer('io.example/server');
    const second = await getMcpRegistryServer('io.example/server');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(second?.name).toBe('Example');
  });

  it('coalesces concurrent cold lookups for the same server', async () => {
    let resolveFetch!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => {
      resolveFetch = resolve;
    });
    const fetchMock = jest.spyOn(global, 'fetch').mockReturnValue(pending);

    const first = getMcpRegistryServer('io.example/server');
    const second = getMcpRegistryServer('io.example/server');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(serverResponse('io.example/server', 'Example'));
    const [firstItem, secondItem] = await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(secondItem).toBe(firstItem);
  });

  it('refetches a cached server after the positive TTL expires', async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => serverResponse('io.example/server', 'Example'));

    const first = await getMcpRegistryServer('io.example/server');
    now += MCP_REGISTRY_SERVER_CACHE_TTL_MS - 1;
    const cached = await getMcpRegistryServer('io.example/server');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached).toBe(first);

    now += 1;
    const refreshed = await getMcpRegistryServer('io.example/server');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshed).not.toBe(first);
    expect(refreshed).toEqual(first);
  });

  it('caches a genuine 404 for the shorter negative TTL', async () => {
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(serverResponse('io.example/server', 'Example'));

    expect(await getMcpRegistryServer('io.example/server')).toBeNull();
    now += MCP_REGISTRY_NOT_FOUND_CACHE_TTL_MS - 1;
    expect(await getMcpRegistryServer('io.example/server')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 1;
    const server = await getMcpRegistryServer('io.example/server');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(server?.name).toBe('Example');
  });

  it('evicts the least recently used server at max capacity, respecting refreshes', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input));
      const segment = url.pathname.split('/')[3];
      const name = decodeURIComponent(segment ?? '');
      return serverResponse(name);
    });

    for (let i = 0; i < MCP_REGISTRY_SERVER_CACHE_MAX_SIZE; i += 1) {
      await getMcpRegistryServer(`io.example/server-${i}`);
    }
    expect(fetchMock).toHaveBeenCalledTimes(MCP_REGISTRY_SERVER_CACHE_MAX_SIZE);

    const refreshed = await getMcpRegistryServer('io.example/server-0');
    expect(fetchMock).toHaveBeenCalledTimes(MCP_REGISTRY_SERVER_CACHE_MAX_SIZE);
    expect(refreshed?.sourceId).toBe('io.example/server-0');

    await getMcpRegistryServer('io.example/overflow');
    expect(fetchMock).toHaveBeenCalledTimes(MCP_REGISTRY_SERVER_CACHE_MAX_SIZE + 1);

    await getMcpRegistryServer('io.example/server-0');
    expect(fetchMock).toHaveBeenCalledTimes(MCP_REGISTRY_SERVER_CACHE_MAX_SIZE + 1);

    await getMcpRegistryServer('io.example/server-1');
    expect(fetchMock).toHaveBeenCalledTimes(MCP_REGISTRY_SERVER_CACHE_MAX_SIZE + 2);
  });

  it('does not cache a 503 response and retries on the next call', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(serverResponse('io.example/server'));

    await expect(getMcpRegistryServer('io.example/server')).rejects.toThrow(
      'The MCP registry responded with 503.'
    );
    const server = await getMcpRegistryServer('io.example/server');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(server?.sourceId).toBe('io.example/server');
  });

  it('does not cache a rejected fetch and retries on the next call', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockRejectedValueOnce(new Error('The operation was aborted due to timeout'))
      .mockResolvedValueOnce(serverResponse('io.example/server'));

    await expect(getMcpRegistryServer('io.example/server')).rejects.toThrow(
      'The operation was aborted due to timeout'
    );
    const server = await getMcpRegistryServer('io.example/server');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(server?.sourceId).toBe('io.example/server');
  });

  it('does not cache malformed 200 payloads and retries on the next call', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('not json'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ foo: 'bar' })))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server: { name: 'io.example/old' },
            _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated' } },
          })
        )
      )
      .mockResolvedValueOnce(serverResponse('io.example/server'));

    await expect(getMcpRegistryServer('io.example/server')).rejects.toThrow();
    expect(await getMcpRegistryServer('io.example/server')).toBeNull();
    expect(await getMcpRegistryServer('io.example/server')).toBeNull();
    const server = await getMcpRegistryServer('io.example/server');

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(server?.sourceId).toBe('io.example/server');
  });

  it('invalidates cached servers and refetches on the next call', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => serverResponse('io.example/server', 'Example'));

    const first = await getMcpRegistryServer('io.example/server');
    invalidateMcpRegistryServerCache();
    const second = await getMcpRegistryServer('io.example/server');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  it('does not let a pre-invalidation request repopulate the cache or clobber a newer in-flight request', async () => {
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    const firstResponse = new Promise<Response>(resolve => {
      resolveFirst = resolve;
    });
    const secondResponse = new Promise<Response>(resolve => {
      resolveSecond = resolve;
    });
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => firstResponse)
      .mockImplementationOnce(() => secondResponse);

    const firstRequest = getMcpRegistryServer('io.example/server');
    invalidateMcpRegistryServerCache();
    const secondRequest = getMcpRegistryServer('io.example/server');

    resolveFirst(serverResponse('io.example/server', 'Stale'));
    expect((await firstRequest)?.name).toBe('Stale');

    // While the stale request settled, the newer request must still be shared.
    const thirdRequest = getMcpRegistryServer('io.example/server');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveSecond(serverResponse('io.example/server', 'Fresh'));
    const [second, third] = await Promise.all([secondRequest, thirdRequest]);
    expect(third).toBe(second);
    expect(second?.name).toBe('Fresh');

    const cached = await getMcpRegistryServer('io.example/server');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cached?.name).toBe('Fresh');
  });

  it('does not let a pre-invalidation request repopulate the cache after a newer request settles', async () => {
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    const firstResponse = new Promise<Response>(resolve => {
      resolveFirst = resolve;
    });
    const secondResponse = new Promise<Response>(resolve => {
      resolveSecond = resolve;
    });
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => firstResponse)
      .mockImplementationOnce(() => secondResponse);

    const firstRequest = getMcpRegistryServer('io.example/server');
    invalidateMcpRegistryServerCache();
    const secondRequest = getMcpRegistryServer('io.example/server');

    resolveSecond(serverResponse('io.example/server', 'Fresh'));
    expect((await secondRequest)?.name).toBe('Fresh');
    resolveFirst(serverResponse('io.example/server', 'Stale'));
    expect((await firstRequest)?.name).toBe('Stale');

    const cached = await getMcpRegistryServer('io.example/server');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cached?.name).toBe('Fresh');
  });
});
