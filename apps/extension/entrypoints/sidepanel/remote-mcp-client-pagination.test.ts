/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, max-lines, promise/avoid-new, vitest/max-expects, vitest/no-conditional-in-test, vitest/no-hooks -- deferred wire fixtures and branch coverage need these patterns */
import { describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServer } from '../../src/shared/remote-mcp';

// Remote-mcp-client transitively imports the OAuth provider, which imports `browser`.
// eslint-disable-next-line vitest/prefer-import-in-mock, jest/no-untyped-mock-factory
vi.mock('#imports', () => ({
  browser: {
    identity: {
      getRedirectURL: () => 'https://abc.chromiumapp.org/remote-mcp',
      launchWebAuthFlow: vi.fn<() => Promise<string | undefined>>(),
    },
  },
}));

// eslint-disable-next-line import/first
import { connectRemoteMcpServer } from './remote-mcp-client';

interface JsonRpcRequest {
  readonly id?: number | string;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface ToolsPage {
  readonly nextCursor?: string;
  readonly tools: readonly { readonly inputSchema: { type: 'object' }; readonly name: string }[];
}

type ToolsListOutcome = Response | ToolsPage;

const tool = (name: string) => ({ inputSchema: { type: 'object' as const }, name });

const jsonResponse = (body: unknown): Response =>
  Response.json(body, {
    headers: { 'Content-Type': 'application/json' },
    status: 200,
  });

const baseServer = (): RemoteMcpServer => ({
  allowInSafeMode: false,
  auth: { type: 'none' },
  cachedTools: [],
  displayName: 'Test Server',
  enabled: true,
  id: 'srv-1',
  lastConnectedAt: undefined,
  lastError: undefined,
  slug: 'test-server',
  status: 'untested',
  url: 'https://mcp.example.com/',
});

const createFakeMcpFetch = (
  onToolsList: (
    cursor: string | undefined,
    id: JsonRpcRequest['id']
  ) => ToolsListOutcome | Promise<ToolsListOutcome>
) => {
  const toolsRequests: JsonRpcRequest[] = [];

  const fetchFn = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof init?.body === 'string' ? init.body : '';
    const request = JSON.parse(raw) as JsonRpcRequest;

    if (request.method === 'initialize') {
      const requestedVersion = request.params?.['protocolVersion'];
      return jsonResponse({
        id: request.id,
        jsonrpc: '2.0',
        result: {
          capabilities: { tools: {} },
          protocolVersion: typeof requestedVersion === 'string' ? requestedVersion : '2025-06-18',
          serverInfo: { name: 'test-server', version: '1.0.0' },
        },
      });
    }
    if (request.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (request.method !== 'tools/list') {
      throw new Error(`Unexpected MCP method: ${request.method}`);
    }

    toolsRequests.push(request);
    const cursor = request.params?.['cursor'];
    const outcome = await onToolsList(typeof cursor === 'string' ? cursor : undefined, request.id);
    if (outcome instanceof Response) {
      return outcome;
    }
    return jsonResponse({ id: request.id, jsonrpc: '2.0', result: outcome });
  };

  return { fetch: fetchFn as unknown as typeof fetch, toolsRequests };
};

const connect = (fetchFn: typeof fetch, signal?: AbortSignal) =>
  connectRemoteMcpServer({
    fetch: fetchFn,
    server: baseServer(),
    ...(signal === undefined ? {} : { signal }),
  });

const cursorsOf = (requests: readonly JsonRpcRequest[]): (string | undefined)[] =>
  requests.map(request => {
    const cursor = request.params?.['cursor'];
    return typeof cursor === 'string' ? cursor : undefined;
  });

describe('remote MCP tools/list pagination', () => {
  it('follows nextCursor in order without params on the first page', async () => {
    const pages: Record<string, ToolsPage> = {
      '': { nextCursor: 'page-2', tools: [tool('alpha')] },
      'page-2': { nextCursor: 'page-3', tools: [tool('beta'), tool('gamma')] },
      'page-3': { tools: [tool('delta')] },
    };
    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => pages[cursor ?? '']!);

    const result = await connect(fetch);

    expect(result.status).toBe('connected');
    expect(result.cachedTools.map(cached => cached.name)).toStrictEqual([
      'alpha',
      'beta',
      'gamma',
      'delta',
    ]);
    expect(toolsRequests).toHaveLength(3);
    expect(Object.hasOwn(toolsRequests[0]!, 'params')).toBe(false);
    expect(cursorsOf(toolsRequests)).toStrictEqual([undefined, 'page-2', 'page-3']);
  });

  it('keeps scanning across empty intermediate pages and preserves tool order', async () => {
    const pages: Record<string, ToolsPage> = {
      '': { nextCursor: 'page-2', tools: [tool('alpha')] },
      'page-2': { nextCursor: 'page-3', tools: [] },
      'page-3': { tools: [tool('beta')] },
    };
    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => pages[cursor ?? '']!);

    const result = await connect(fetch);

    expect(result.status).toBe('connected');
    expect(result.cachedTools.map(cached => cached.name)).toStrictEqual(['alpha', 'beta']);
    expect(toolsRequests).toHaveLength(3);
  });

  it('treats an empty-string nextCursor as the final page', async () => {
    const { fetch, toolsRequests } = createFakeMcpFetch(() => ({
      nextCursor: '',
      tools: [tool('alpha')],
    }));

    const result = await connect(fetch);

    expect(result.status).toBe('connected');
    expect(result.cachedTools.map(cached => cached.name)).toStrictEqual(['alpha']);
    expect(toolsRequests).toHaveLength(1);
  });

  it('stops on a repeated or cyclic cursor instead of looping forever', async () => {
    const pages: Record<string, ToolsPage> = {
      '': { nextCursor: 'cursor-a', tools: [tool('first')] },
      'cursor-a': { nextCursor: 'cursor-b', tools: [tool('second')] },
      'cursor-b': { nextCursor: 'cursor-a', tools: [tool('third')] },
    };
    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => pages[cursor ?? '']!);

    const result = await connect(fetch);

    expect(result.status).toBe('connected');
    expect(result.cachedTools.map(cached => cached.name)).toStrictEqual([
      'first',
      'second',
      'third',
    ]);
    expect(toolsRequests).toHaveLength(3);
  });

  it('stops once accumulated tools reach the per-server cache bound', async () => {
    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => {
      const pageNumber = cursor === undefined ? 1 : Number(cursor);
      return {
        nextCursor: String(pageNumber + 1),
        tools: Array.from({ length: 100 }, (_unused, index) => tool(`tool-${pageNumber}-${index}`)),
      };
    });

    const result = await connect(fetch);

    expect(result.status).toBe('connected');
    expect(result.cachedTools).toHaveLength(256);
    expect(toolsRequests).toHaveLength(3);
  });

  it('stops after the maximum page count when a server never stops paginating', async () => {
    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => {
      const pageNumber = cursor === undefined ? 1 : Number(cursor);
      return {
        nextCursor: String(pageNumber + 1),
        tools: [tool(`tool-${pageNumber}`)],
      };
    });

    const result = await connect(fetch);

    expect(result.status).toBe('connected');
    expect(result.cachedTools).toHaveLength(64);
    expect(toolsRequests).toHaveLength(64);
  });

  it('clears cached tools and maps a mid-pagination 401 to needs_auth', async () => {
    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => {
      if (cursor === undefined) {
        return { nextCursor: 'page-2', tools: [tool('alpha')] };
      }
      return new Response('Unauthorized', { status: 401 });
    });

    const result = await connect(fetch);

    expect(result.status).toBe('needs_auth');
    expect(result.cachedTools).toStrictEqual([]);
    expect(result.lastError).toBe(
      'This server needs credentials. Add a bearer token, a custom header, or OAuth in Edit.'
    );
    expect(toolsRequests).toHaveLength(2);
  });

  it('clears cached tools and maps a mid-pagination JSON-RPC error to unavailable', async () => {
    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => {
      if (cursor === undefined) {
        return { nextCursor: 'page-2', tools: [tool('alpha')] };
      }
      return jsonResponse({
        error: { code: -32_602, message: 'Invalid params' },
        id: 2,
        jsonrpc: '2.0',
      });
    });

    const result = await connect(fetch);

    expect(result.status).toBe('unavailable');
    expect(result.cachedTools).toStrictEqual([]);
    expect(result.lastError).toContain('Invalid params');
    expect(toolsRequests).toHaveLength(2);
  });

  it('stops paginating when the caller aborts mid-connection', async () => {
    const controller = new AbortController();
    // eslint-disable-next-line init-declarations -- assigned inside the deferred fetch promise
    let signalPageRequested: (() => void) | undefined;
    const secondPageRequested = new Promise<void>(resolve => {
      signalPageRequested = () => {
        resolve();
      };
    });

    const { fetch, toolsRequests } = createFakeMcpFetch(cursor => {
      if (cursor === undefined) {
        return { nextCursor: 'page-2', tools: [tool('alpha')] };
      }
      signalPageRequested?.();
      return new Promise<Response>((_resolve, reject) => {
        const rejectAborted = () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        };
        if (controller.signal.aborted) {
          rejectAborted();
          return;
        }
        controller.signal.addEventListener('abort', rejectAborted, { once: true });
      });
    });

    const pending = connect(fetch, controller.signal);
    await secondPageRequested;
    controller.abort();
    const result = await pending;

    expect(result.status).toBe('unavailable');
    expect(result.cachedTools).toStrictEqual([]);
    expect(toolsRequests).toHaveLength(2);
  });
});
