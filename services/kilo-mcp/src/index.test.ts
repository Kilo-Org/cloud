import type * as NodeCryptoModule from 'node:crypto';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { clearKiloSessionTokenCache } from './auth';
import worker, {
  MAX_MCP_REQUEST_BODY_BYTES,
  apiHandler,
  canUseProtectedActions,
  canUseSendFeedback,
  createMcpHandler,
  resolveExternalToken,
  resolveUtsStepUpScope,
} from './index';
import {
  ANONYMOUS_DISTINCT_ID,
  clearSessionHashCache,
  createMcpAnalytics,
  SESSION_HASH_MAX_CACHE_KEY_LENGTH,
  type McpAnalytics,
} from './analytics';
import { ORGANIZATION_ID_HEADER } from './auth';
import type * as AuthHttpModule from './auth/http';
import type * as RefreshReuseModule from './oauth/refresh-reuse';
import {
  MAX_FEEDBACK_PATH_LENGTH,
  MAX_FEEDBACK_TEXT_LENGTH,
  MAX_FEEDBACK_TOOL_LENGTH,
} from './schemas';
import { MAX_SEARCH_QUERY_LENGTH } from './search';
import { cappedSearchResults, MAX_RESULT_BYTES } from './call';
import type {
  Catalog,
  ForwardedAuth,
  GrantProps,
  OtpSubmitOutcome,
  ProtectedRequestsApi,
  SearchResult,
} from './types';

const hashState = vi.hoisted(() => ({ createHashCalls: 0 }));

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof NodeCryptoModule>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      hashState.createHashCalls += 1;
      return actual.createHash(...args);
    },
  };
});

/** The default fetch handlers take the Worker ExecutionContext. */
const TEST_CTX = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/** Inline test catalog (no committed fixture; tests never depend on catalog drift). */
const testCatalog: Catalog = {
  'organizations.list': {
    path: 'organizations.list',
    kind: 'query',
    summary: 'List the organizations the user belongs to.',
    inputSchema: {},
    tags: ['organizations'],
    searchBlob: 'organizations.list List the organizations the user belongs to. organizations list',
  },
  'cliSessions.search': {
    path: 'cliSessions.search',
    kind: 'query',
    summary: 'Search the user CLI sessions by keyword.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { query: { type: 'string', minLength: 1 } },
      required: ['query'],
    },
    tags: ['clisessions'],
    searchBlob:
      'cliSessions.search Search the user CLI sessions by keyword. clisessions search query',
  },
  'admin.getMetrics': {
    path: 'admin.getMetrics',
    kind: 'query',
    summary: 'Get admin-only platform metrics.',
    inputSchema: {},
    tags: ['admin'],
    searchBlob: 'admin.getMetrics Get admin-only platform metrics. admin getmetrics metrics',
    admin: true,
  },
  'debug.getState': {
    path: 'debug.getState',
    kind: 'query',
    summary: 'Read the debug platform state.',
    inputSchema: {},
    tags: ['debug'],
    searchBlob: 'debug.getState Read the debug platform state. debug getstate state',
    debug: true,
  },
  'debug.echoText': {
    path: 'debug.echoText',
    kind: 'query',
    summary: 'Echoes a short string back from the debug router.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'string',
      minLength: 2,
      maxLength: 100,
    },
    tags: ['debug'],
    searchBlob: 'debug.echoText Echoes a short string back from the debug router. debug echotext',
    debug: true,
  },
  'debug.setFlag': {
    path: 'debug.setFlag',
    kind: 'query',
    summary: 'Read a debug flag through the debug router.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { verbose: { type: 'boolean' } },
      required: ['verbose'],
      additionalProperties: false,
    },
    tags: ['debug'],
    searchBlob: 'debug.setFlag Read a debug flag through the debug router. debug setflag verbose',
    debug: true,
  },
  'cliSessions.revokeAll': {
    path: 'cliSessions.revokeAll',
    kind: 'mutation',
    summary: 'Revoke every CLI session the user has.',
    inputSchema: {},
    tags: ['clisessions'],
    searchBlob: 'cliSessions.revokeAll Revoke every CLI session the user has. clisessions revoke',
  },
  'teams.create': {
    path: 'teams.create',
    kind: 'mutation',
    summary: 'Create a team in the organization.',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { name: { type: 'string', minLength: 1 } },
      required: ['name'],
      additionalProperties: false,
    },
    tags: ['teams'],
    searchBlob: 'teams.create Create a team in the organization. teams create name',
  },
};

/** The props-derived credentials the OAuth provider hands the API handler. */
const AUTH: ForwardedAuth = {
  authorization: 'Bearer kilo-token',
  organizationId: 'org-1',
  kiloUserId: 'user-1',
  clientId: 'client-1',
  adminEnabled: false,
};

/**
 * The same grant, but opted into admin and debug endpoints at sign-in: enabled,
 * eligible, with the per-connection sessionId a pending request binds to.
 */
const AUTH_ADMIN: ForwardedAuth = {
  ...AUTH,
  adminEnabled: true,
  adminEligible: true,
  sessionId: 'session-1',
};

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** The recorded `createProtectedRequest` inputs, for assertions. */
type CreatedProtectedRequest = Parameters<ProtectedRequestsApi['createProtectedRequest']>[0];

/**
 * A fake pending-request store. `created` captures what `call_protected`
 * recorded; `peek`/`outcome` script what a `submit_otp` finds and claims.
 */
function fakeRequestsStore(options?: {
  id?: string;
  expiresAt?: string;
  peek?: 'pending' | 'gone' | { status: 'locked'; retryAfterSeconds: number };
  outcome?: OtpSubmitOutcome;
}): ProtectedRequestsApi & { created: CreatedProtectedRequest[] } {
  const created: CreatedProtectedRequest[] = [];
  return {
    created,
    async createProtectedRequest(input) {
      created.push(input);
      return {
        id: options?.id ?? 'req-1',
        expiresAt: options?.expiresAt ?? '2026-09-16T00:05:00.000Z',
      };
    },
    async peekProtectedRequest() {
      if (typeof options?.peek === 'object') return options.peek;
      return options?.peek === 'gone' ? { status: 'gone' } : { status: 'pending' };
    },
    async verifyOtpAndClaim() {
      return options?.outcome ?? { status: 'not_pending' };
    },
  };
}

/** A fetch fake that answers the `user.getMe` admin re-check. */
function adminCheckFetch(isAdmin: boolean): Mock<typeof fetch> {
  return vi.fn<typeof fetch>(async () => Response.json({ result: { data: { isAdmin } } }));
}

/** Normalizes a fetch input to its URL string. */
function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/** The URLs a fetch mock was called with. */
function calledUrls(fetchImpl: Mock<typeof fetch>): string[] {
  return fetchImpl.mock.calls.map(call => requestUrl(call[0]));
}

function makeHandler(fetchImpl?: typeof fetch) {
  return createMcpHandler({
    catalog: testCatalog,
    webBaseUrl: 'https://app.kilo.ai',
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

/**
 * A handler with the protected-request store (and optionally a fetch fake and a
 * catalog). Omitting `requests` is the unbound-store case.
 */
function protectedHandler(options?: {
  requests?: ProtectedRequestsApi;
  fetchImpl?: typeof fetch;
  catalog?: Catalog;
  analytics?: McpAnalytics;
}): ReturnType<typeof createMcpHandler> {
  return createMcpHandler({
    catalog: options?.catalog ?? testCatalog,
    webBaseUrl: 'https://app.kilo.ai',
    ...(options?.requests ? { protectedRequests: options.requests } : {}),
    ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options?.analytics ? { analytics: options.analytics } : {}),
  });
}

async function rpc(
  handler: ReturnType<typeof makeHandler>,
  body: unknown,
  auth: ForwardedAuth = AUTH,
  headers: Record<string, string> = {}
): Promise<Response> {
  return handler(
    new Request('https://kilo-mcp.test/mcp', {
      method: 'POST',
      headers: { ...JSON_HEADERS, ...headers },
      body: JSON.stringify(body),
    }),
    auth
  );
}

async function rpcResult(body: unknown, fetchImpl?: typeof fetch, auth: ForwardedAuth = AUTH) {
  const response = await rpc(makeHandler(fetchImpl), body, auth);
  return { response, json: (await response.json()) as Record<string, unknown> };
}

type ToolErrorPayload = {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
  _meta?: { 'ai.kilo/error'?: Record<string, unknown> };
};

function toolErrorOf(json: Record<string, unknown>): {
  code: number;
  message: string;
  data: Record<string, unknown>;
} {
  expect(json['error']).toBeUndefined();
  const result = json['result'] as ToolErrorPayload;
  expect(result.isError).toBe(true);
  const meta = result._meta?.['ai.kilo/error'] ?? {};
  return {
    code: meta['code'] as number,
    message: result.content[0]!.text,
    data: meta,
  };
}

describe('routing and transport', () => {
  it('answers CORS preflight with the shared header set', async () => {
    const response = await makeHandler()(
      new Request('https://kilo-mcp.test/mcp', { method: 'OPTIONS' }),
      AUTH
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain('Mcp-Session-Id');
  });

  it('is stateless POST-only: GET /mcp is 405 with RFC 9110 Allow header', async () => {
    const response = await makeHandler()(
      new Request('https://kilo-mcp.test/mcp', { method: 'GET' }),
      AUTH
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST, OPTIONS');
  });

  it('enforces Host and Origin DNS-rebinding protection (403 on invalid localhost or insecure origins)', async () => {
    const handler = makeHandler();
    const validBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

    const evilHost = await handler(
      new Request('http://127.0.0.1:8815/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: 'evil.example.com',
          Origin: 'http://evil.example.com',
        },
        body: validBody,
      }),
      AUTH
    );
    expect(evilHost.status).toBe(403);
    expect(await evilHost.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600 },
    });

    // DNS rebinding where the HTTP runtime synthesizes request.url from the attacker's Host header
    const reboundHttpUrl = await handler(
      new Request('http://attacker.example:8815/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: 'attacker.example:8815',
          Origin: 'http://attacker.example',
        },
        body: validBody,
      }),
      AUTH
    );
    expect(reboundHttpUrl.status).toBe(403);

    const evilOriginLocalhost = await handler(
      new Request('http://localhost:8815/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://attacker.example',
        },
        body: validBody,
      }),
      AUTH
    );
    expect(evilOriginLocalhost.status).toBe(403);

    const nullOrigin = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'null' },
        body: validBody,
      }),
      AUTH
    );
    expect(nullOrigin.status).toBe(403);

    const insecureRemoteOrigin = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example.com' },
        body: validBody,
      }),
      AUTH
    );
    expect(insecureRemoteOrigin.status).toBe(403);

    const okLocalhost = await handler(
      new Request('http://127.0.0.1:8815/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: '127.0.0.1:8815',
          Origin: 'http://127.0.0.1:8815',
        },
        body: validBody,
      }),
      AUTH
    );
    expect(okLocalhost.status).toBe(200);

    // Host mismatch WITHOUT Origin (exercises Host check independently of Origin)
    const hostMismatchNoOrigin = await handler(
      new Request('http://localhost:8815/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'evil.example:8815' },
        body: validBody,
      }),
      AUTH
    );
    expect(hostMismatchNoOrigin.status).toBe(403);

    // Non-authority Host values (userinfo / path injection) are rejected without Origin
    for (const malformedHost of ['evil.com@localhost', 'localhost/path', 'localhost?x=1']) {
      const badHostRes = await handler(
        new Request('http://localhost:8815/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Host: malformedHost },
          body: validBody,
        }),
        AUTH
      );
      expect(badHostRes.status).toBe(403);
    }

    // Production expectedHostname path: rejects mismatched or userinfo-spoofed Host without Origin
    const prodHandler = createMcpHandler({
      catalog: {},
      webBaseUrl: 'https://app.kilo.ai',
      expectedHostname: 'mcp.kiloapps.io',
    });
    for (const badProdHost of ['evil.example', 'attacker@mcp.kiloapps.io', 'mcp.kiloapps.io/x']) {
      const blockedProd = await prodHandler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Host: badProdHost },
          body: validBody,
        }),
        AUTH
      );
      expect(blockedProd.status).toBe(403);
    }
    const okProd = await prodHandler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'mcp.kiloapps.io' },
        body: validBody,
      }),
      AUTH
    );
    expect(okProd.status).toBe(200);
    expect(okProd.headers.get('Access-Control-Allow-Headers')).toContain(
      'x-kilocode-organizationid'
    );

    // Non-browser dev stack callers (Docker sandboxes & LAN mobile devices) without Origin pass
    const devHandler = createMcpHandler({
      catalog: {},
      webBaseUrl: 'http://localhost:3000',
      expectedHostname: 'localhost',
    });
    for (const devHost of [
      'host.docker.internal:8815',
      '192.168.1.10:8815',
      'abc.trycloudflare.com',
    ]) {
      const okDev = await devHandler(
        new Request(`http://${devHost}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Host: devHost },
          body: validBody,
        }),
        AUTH
      );
      expect(okDev.status).toBe(200);

      // Same host WITH an attacker Origin header is still blocked
      const blockedBrowserDev = await devHandler(
        new Request(`http://${devHost}/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Host: devHost,
            Origin: 'http://evil.example.com',
          },
          body: validBody,
        }),
        AUTH
      );
      expect(blockedBrowserDev.status).toBe(403);
    }

    const okHttpsOrigin = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.kilo.ai' },
        body: validBody,
      }),
      AUTH
    );
    expect(okHttpsOrigin.status).toBe(200);

    const okExtensionOrigin = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'chrome-extension://abcdefghijklmnop',
        },
        body: validBody,
      }),
      AUTH
    );
    expect(okExtensionOrigin.status).toBe(200);

    const blockedExtensionOnLocalhost = await handler(
      new Request('http://127.0.0.1:8815/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'chrome-extension://abcdefghijklmnop',
        },
        body: validBody,
      }),
      AUTH
    );
    expect(blockedExtensionOnLocalhost.status).toBe(403);
  });

  it('rejects notifications with a mismatched SEP-2243 Mcp-Method header', async () => {
    const response = await makeHandler()(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'tools/call',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }),
      AUTH
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32020);
  });

  it('rejects a parse error and a batch request with HTTP 400', async () => {
    const handler = makeHandler();
    const bad = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{not json',
      }),
      AUTH
    );
    expect(bad.status).toBe(400);
    expect(bad.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const badBody = (await bad.json()) as { id: unknown; error: { code: number } };
    expect(badBody.id).toBeNull();
    expect(badBody.error.code).toBe(-32700);

    const batch = await rpc(handler, [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ]);
    expect(batch.status).toBe(400);
    expect(batch.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const batchBody = (await batch.json()) as { id: unknown; error: { code: number } };
    expect(batchBody.id).toBeNull();
    expect(batchBody.error.code).toBe(-32600);
  });

  it('returns 413 for oversized POST /mcp bodies by declared Content-Length and chunked stream before JSON.parse', async () => {
    const handler = makeHandler();
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      let declaredPulled = false;
      const declaredStream = new ReadableStream<Uint8Array>({
        pull() {
          declaredPulled = true;
        },
      });
      const declaredOversized = await handler(
        new Request('https://kilo-mcp.test/mcp', {
          method: 'POST',
          headers: {
            ...JSON_HEADERS,
            'Content-Length': String(MAX_MCP_REQUEST_BODY_BYTES + 1),
          },
          body: declaredStream,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' }),
        AUTH
      );
      expect(declaredOversized.status).toBe(413);
      expect(declaredPulled).toBe(false);
      expect(parseSpy).not.toHaveBeenCalled();

      let cancelled = false;
      const chunk = new Uint8Array(64 * 1024).fill(0x61);
      const chunkedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const chunkedOversized = await handler(
        new Request('https://kilo-mcp.test/mcp', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: chunkedStream,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' }),
        AUTH
      );
      expect(chunkedOversized.status).toBe(413);
      expect(cancelled).toBe(true);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('answers notifications with 202 and no body', async () => {
    const response = await rpc(makeHandler(), {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
  });

  it('rejects unknown methods with -32601', async () => {
    const { json } = await rpcResult({ jsonrpc: '2.0', id: 7, method: 'nonexistent/method' });
    expect((json as { error: { code: number } }).error.code).toBe(-32601);
    expect((json as { id: number }).id).toBe(7);
  });
});

describe('JSON-RPC envelope validation (zod)', () => {
  it('rejects a non-object message and a message without a method', async () => {
    const nonObject = await rpcResult('just a string');
    expect(nonObject.response.status).toBe(400);
    expect((nonObject.json as { error: { code: number } }).error.code).toBe(-32600);

    const noMethod = await rpcResult({ jsonrpc: '2.0', id: 5 });
    expect(noMethod.response.status).toBe(400);
    expect((noMethod.json as { error: { code: number } }).error.code).toBe(-32600);
    expect((noMethod.json as { id: number }).id).toBe(5);
  });

  it('rejects an empty or non-string method', async () => {
    const empty = await rpcResult({ jsonrpc: '2.0', id: 6, method: '   ' });
    expect(empty.response.status).toBe(400);
    expect((empty.json as { error: { code: number } }).error.code).toBe(-32600);
    expect((empty.json as { id: number }).id).toBe(6);
  });

  it('requires jsonrpc "2.0" and non-null string/integer id on requests', async () => {
    const wrongVersion = await rpcResult({ jsonrpc: '1.0', id: 1, method: 'ping' });
    expect(wrongVersion.response.status).toBe(400);
    expect((wrongVersion.json as { error: { code: number } }).error.code).toBe(-32600);

    const missingVersion = await rpcResult({ id: 2, method: 'ping' });
    expect(missingVersion.response.status).toBe(400);
    expect((missingVersion.json as { error: { code: number } }).error.code).toBe(-32600);

    const nullId = await rpcResult({ jsonrpc: '2.0', id: null, method: 'ping' });
    expect(nullId.response.status).toBe(400);
    expect((nullId.json as { error: { code: number } }).error.code).toBe(-32600);

    const floatId = await rpcResult({ jsonrpc: '2.0', id: 1.5, method: 'ping' });
    expect(floatId.response.status).toBe(400);
    expect((floatId.json as { error: { code: number } }).error.code).toBe(-32600);
    expect((floatId.json as { id: unknown }).id).toBeNull();

    const missingId = await rpcResult({ jsonrpc: '2.0', method: 'ping' });
    expect(missingId.response.status).toBe(400);
    expect((missingId.json as { error: { code: number } }).error.code).toBe(-32600);
  });
});

describe('initialize / ping / tools/list', () => {
  it('initialize echoes the protocol version and plain instructions for a non-admin grant', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {} },
    });
    const result = (json as { result: Record<string, never> }).result;
    expect(result['protocolVersion']).toBe('2025-06-18');
    expect(result['serverInfo']).toMatchObject({ name: 'kilo-mcp' });
    expect(result['capabilities']).toMatchObject({ tools: {} });
    // A connection without the opt-in must never see an admin or debug word.
    const instructions = result['instructions'] as string;
    expect(instructions).toContain('search (find catalog endpoints) and call (invoke one by path)');
    expect(instructions.toLowerCase()).not.toContain('admin');
    expect(instructions.toLowerCase()).not.toContain('debug');
  });

  it('initialize names call_protected and submit_otp for an opted-in admin grant', async () => {
    const response = await rpc(
      makeHandler(),
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      },
      AUTH_ADMIN
    );
    const instructions = ((await response.json()) as { result: { instructions: string } }).result
      .instructions;
    expect(instructions).toContain('call_protected');
    expect(instructions).toContain('submit_otp');
    expect(instructions).toContain('authenticator app');
    expect(instructions).toContain('fixed once call_protected returns');
  });

  it('rejects malformed initialize params with -32602', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: 42 },
    });
    expect((json as { error: { code: number } }).error.code).toBe(-32602);
  });

  it('ping returns an empty result', async () => {
    const { json } = await rpcResult({ jsonrpc: '2.0', id: 3, method: 'ping' });
    expect((json as { result: unknown }).result).toEqual({});
  });

  it('tools/list returns exactly search and call, each telling the agent to search first', async () => {
    const { json } = await rpcResult({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    const tools = (
      json as {
        result: {
          tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
        };
      }
    ).result.tools;
    expect(tools.map(tool => tool.name)).toEqual(['search', 'call']);
    expect(tools[0]!.description.toLowerCase()).toContain('search');
    expect(tools[1]!.description.toLowerCase()).toContain('search');
    expect(tools[0]!.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        // The advertised bound and the parser's bound come from the same
        // constant, so an agent that respects the schema never meets the
        // refusal.
        query: { type: 'string', maxLength: MAX_SEARCH_QUERY_LENGTH },
        limit: { type: 'integer' },
      },
      required: ['query'],
    });
    expect(tools[1]!.inputSchema).toMatchObject({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    });
    // The input value's shape belongs to the endpoint's published schema, so
    // the tool must not constrain it to an object: debug.badInputError takes a
    // string, and a record-only argument left that row uncallable.
    const inputProperty = (
      tools[1]!.inputSchema.properties as Record<string, Record<string, unknown>>
    ).input;
    expect(inputProperty).toBeDefined();
    expect(inputProperty).not.toHaveProperty('type');
  });

  it('tools/list adds call_protected and submit_otp only for an opted-in admin grant', async () => {
    const response = await rpc(
      makeHandler(),
      { jsonrpc: '2.0', id: 5, method: 'tools/list' },
      AUTH_ADMIN
    );
    const tools = (
      (await response.json()) as {
        result: {
          tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
        };
      }
    ).result.tools;
    expect(tools.map(tool => tool.name)).toEqual([
      'search',
      'call',
      'call_protected',
      'submit_otp',
    ]);
    const callProtected = tools[2]!;
    expect(callProtected.description).toContain('authenticator app');
    expect(callProtected.description).toContain('fixed once this returns');
    expect(callProtected.inputSchema).toMatchObject({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    });
    const submitOtp = tools[3]!;
    expect(submitOtp.description).toContain('authenticator app');
    expect(submitOtp.description).toContain('cannot change here');
    expect(submitOtp.inputSchema).toMatchObject({
      type: 'object',
      properties: { request_id: { type: 'string' }, otp: { type: 'string' } },
      required: ['request_id', 'otp'],
    });
  });

  it('tools/list gates on the sessionId: an opted-in grant without one sees only search and call', async () => {
    for (const auth of [
      { ...AUTH, adminEnabled: true, adminEligible: true },
      { ...AUTH_ADMIN, sessionId: '' },
      { ...AUTH_ADMIN, adminEligible: false },
      { ...AUTH_ADMIN, adminEnabled: false },
    ]) {
      const response = await rpc(
        makeHandler(),
        { jsonrpc: '2.0', id: 6, method: 'tools/list' },
        auth
      );
      const tools = ((await response.json()) as { result: { tools: Array<{ name: string }> } })
        .result.tools;
      expect(tools.map(tool => tool.name)).toEqual(['search', 'call']);
    }
    expect(canUseProtectedActions(AUTH_ADMIN)).toBe(true);
    expect(canUseProtectedActions(AUTH)).toBe(false);
  });

  it('a connection without the opt-in cannot discover or call the protected tools', async () => {
    // Every other connection gets the ordinary unknown-tool answer for either
    // name — the tools are unlisted and unreachable, so neither can leak.
    for (const auth of [AUTH, { ...AUTH, adminEnabled: true, adminEligible: true }]) {
      for (const name of ['call_protected', 'submit_otp']) {
        const { json } = await rpcResult(
          {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name, arguments: {} },
          },
          undefined,
          auth
        );
        expect((json as { error: { code: number; message: string } }).error.code).toBe(-32602);
        expect((json as { error: { code: number; message: string } }).error.message).toBe(
          `Unknown tool "${name}". Available tools: search, call.`
        );
      }
    }
  });
});

describe('tools/call params and arguments validation (zod)', () => {
  it('rejects tools/call without a params object', async () => {
    const { json } = await rpcResult({ jsonrpc: '2.0', id: 8, method: 'tools/call' });
    expect((json as { error: { code: number } }).error.code).toBe(-32602);
  });

  it('rejects a missing or blank tool name', async () => {
    const blank = await rpcResult({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: '   ' },
    });
    expect((blank.json as { error: { code: number } }).error.code).toBe(-32602);
  });

  it('rejects non-object arguments at the JSON-RPC boundary', async () => {
    for (const args of [[], 5, 'nope']) {
      const { json } = await rpcResult({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'search', arguments: args },
      });
      expect((json as { error: { code: number } }).error.code).toBe(-32602);
    }
  });

  it('rejects search without a query and call without a path as SEP-1303 tool execution errors', async () => {
    const noQuery = await rpcResult({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'search', arguments: {} },
    });
    expect(toolErrorOf(noQuery.json).code).toBe(-32602);

    const noPath = await rpcResult({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'call', arguments: {} },
    });
    expect(toolErrorOf(noPath.json).code).toBe(-32602);
  });

  it('call accepts the scalar input a published schema describes and forwards exactly it', async () => {
    // A published schema may describe a scalar (not an object); the tool
    // argument must accept it instead of demanding an object, or the row can
    // never be called at all.
    const scalarCatalog: Catalog = {
      'reports.echo': {
        path: 'reports.echo',
        kind: 'query',
        summary: 'Echoes a short string back.',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'string',
          minLength: 2,
          maxLength: 100,
        },
        tags: ['reports'],
        searchBlob: 'reports.echo Echoes a short string back. reports echo',
      },
    };
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: 'you sent: hello' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const response = await rpc(
      protectedHandler({ catalog: scalarCatalog, fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 25,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'reports.echo', input: 'hello' } },
      },
      AUTH
    );
    const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
    expect(json.result.content[0]!.text).toBe('"you sent: hello"');
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://app.kilo.ai/api/trpc/reports.echo?input=%22hello%22');
  });

  it('call decodes a JSON-encoded object input before forwarding it', async () => {
    // The published `input` property carries a description and no JSON Schema
    // `type`, so a client may serialize the object argument as a JSON string.
    // The schema for the catalog row still decides what is forwarded.
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: { sessions: [] } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const response = await rpc(
      protectedHandler({ fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 28,
        method: 'tools/call',
        params: {
          name: 'call',
          arguments: { path: 'cliSessions.search', input: '{"query":"deploy"}' },
        },
      },
      AUTH
    );
    const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
    expect(json.result.content[0]!.text).toBe('{"sessions":[]}');
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.get('input')).toBe('{"query":"deploy"}');
  });

  it('call still refuses a JSON string that does not satisfy the row schema', async () => {
    const fetchImpl = vi.fn();
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 29,
        method: 'tools/call',
        params: {
          name: 'call',
          arguments: { path: 'cliSessions.search', input: '{"query":""}' },
        },
      },
      fetchImpl
    );
    expect(toolErrorOf(json).code).toBe(-32602);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('call_protected accepts the scalar input a published schema describes and records exactly it', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({ id: 'req-scalar' });
    const response = await rpc(
      protectedHandler({ requests, fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 26,
        method: 'tools/call',
        params: { name: 'call_protected', arguments: { path: 'debug.echoText', input: 'hello' } },
      },
      AUTH_ADMIN
    );
    const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(json.result.content[0]!.text)).toMatchObject({
      status: 'otp_required',
      request_id: 'req-scalar',
    });
    expect(requests.created[0]).toMatchObject({
      path: 'debug.echoText',
      kind: 'debug',
      inputJson: '"hello"',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('call_protected records the decoded object for a JSON-string input, not the encoding', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({ id: 'req-json' });
    const response = await rpc(
      protectedHandler({ requests, fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'call_protected',
          arguments: { path: 'debug.setFlag', input: '{"verbose":true}' },
        },
      },
      AUTH_ADMIN
    );
    const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(json.result.content[0]!.text)).toMatchObject({
      status: 'otp_required',
      request_id: 'req-json',
    });
    expect(requests.created[0]).toMatchObject({
      path: 'debug.setFlag',
      kind: 'debug',
      inputJson: '{"verbose":true}',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('unknown tool names are rejected', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 27,
      method: 'tools/call',
      params: { name: 'delete', arguments: {} },
    });
    expect((json as { error: { code: number; message: string } }).error.message).toContain(
      'Unknown tool'
    );
  });
});

describe('tools/call search', () => {
  it('happy: returns catalog rows for a matching query', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'organizations list' } },
    });
    const content = (json as { result: { content: Array<{ type: string; text: string }> } }).result
      .content;
    const payload = JSON.parse(content[0]!.text) as {
      results: Array<{
        path: string;
        kind: string;
        summary: string;
        tags: string[];
        score: number;
      }>;
    };
    expect(payload.results[0]?.path).toBe('organizations.list');
    expect(payload.results[0]).toMatchObject({ kind: 'query', tags: ['organizations'] });
  });

  it('happy: returns the published mutation with kind: "mutation" and the schema call applies', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'create a team' } },
    });
    const content = (json as { result: { content: Array<{ text: string }> } }).result.content;
    const payload = JSON.parse(content[0]!.text) as {
      results: Array<{ path: string; kind: string; inputSchema: Record<string, unknown> }>;
    };
    const hit = payload.results[0]!;
    expect(hit).toMatchObject({ path: 'teams.create', kind: 'mutation' });
    // The tool description promises the input schema; the row must carry the
    // exact published schema, naming the property the agent has to send.
    expect(hit.inputSchema).toEqual(testCatalog['teams.create']!.inputSchema);
    expect(hit.inputSchema).toMatchObject({
      properties: { name: { type: 'string', minLength: 1 } },
      required: ['name'],
    });

    // The schema the search returned is what `call` accepts: build the input
    // from its required property list and confirm the call goes through.
    const required = hit.inputSchema['required'] as string[];
    const input = { [required[0]!]: 'core' };
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: { id: 'team-1' } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const called = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: hit.path, input } },
      },
      fetchImpl
    );
    expect('error' in called.json).toBe(false);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://app.kilo.ai/api/trpc/teams.create');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"name":"core"}');
  });

  it('empty: no matches is a zero-row result with a refine-your-query message, not an error', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'zzqqx nothing' } },
    });
    expect('error' in (json as Record<string, unknown>)).toBe(false);
    const text = (json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    const payload = JSON.parse(text) as { results: unknown[]; message: string };
    expect(payload.results).toEqual([]);
    expect(payload.message).toContain('zzqqx nothing');
    expect(payload.message.toLowerCase()).toContain('refine your query');
  });

  it('rejects limit values outside the published 1..50 range', async () => {
    for (const limit of [0, -1, 51, 1.5]) {
      const { json } = await rpcResult({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'organizations', limit } },
      });
      expect(toolErrorOf(json).code).toBe(-32602);
    }
  });

  it('accepts the boundary limits 1 and 50', async () => {
    for (const limit of [1, 50]) {
      const { json } = await rpcResult({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'organizations', limit } },
      });
      expect('result' in (json as Record<string, unknown>)).toBe(true);
    }
  });

  it('omits admin rows for a grant without the admin opt-in and returns them when it opted in', async () => {
    const body = {
      jsonrpc: '2.0',
      id: 27,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'metrics' } },
    };
    const disabled = await rpcResult(body, undefined, AUTH);
    const disabledText = (disabled.json as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    expect(disabledText).not.toContain('admin.getMetrics');

    const enabled = await rpcResult(body, undefined, AUTH_ADMIN);
    const enabledText = (enabled.json as { result: { content: Array<{ text: string }> } }).result
      .content[0]!.text;
    expect(enabledText).toContain('admin.getMetrics');
  });

  it('empty: names the hidden admin and debug endpoints for an admin-eligible grant that did not opt in', async () => {
    const hiddenMessage = async (query: string): Promise<string> => {
      const { json } = await rpcResult(
        {
          jsonrpc: '2.0',
          id: 30,
          method: 'tools/call',
          params: { name: 'search', arguments: { query } },
        },
        undefined,
        { ...AUTH, adminEligible: true }
      );
      return (json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    };
    for (const query of ['metrics', 'debug']) {
      const text = await hiddenMessage(query);
      const payload = JSON.parse(text) as { results: unknown[]; message: string };
      // The catalog does match; the rows are hidden, so the shape stays a
      // zero-row result and the message names both hidden families and the
      // checkbox to tick, with no approval-queue reference.
      expect(payload.results).toEqual([]);
      expect(payload.message).toContain(`No endpoints matched "${query}"`);
      expect(payload.message).toContain(
        'admin or debug endpoints and are hidden for this connection'
      );
      expect(payload.message).toContain('Enable admin and debug actions');
      expect(payload.message).toContain('code from your authenticator app');
      expect(payload.message).not.toContain('queue');
    }
  });

  it('empty: a non-admin or pre-feature grant gets the plain message with no admin or debug trace', async () => {
    const hiddenMessage = async (auth: ForwardedAuth, query: string): Promise<string> => {
      const { json } = await rpcResult(
        {
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: { name: 'search', arguments: { query } },
        },
        undefined,
        auth
      );
      return (json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    };
    // AUTH carries no adminEligible key (a pre-feature grant) and the explicit
    // false both stay non-eligible: no hidden-endpoint sentence, no queue URL.
    for (const auth of [AUTH, { ...AUTH, adminEligible: false }]) {
      for (const query of ['metrics', 'debug', 'zzqqx nothing']) {
        const text = await hiddenMessage(auth, query);
        expect(text).toContain('No endpoints matched');
        expect(text).not.toContain('hidden for this connection');
        expect(text).not.toContain('queue');
      }
    }
  });

  it('returns guarded hits marked requiresApproval with no hint when the grant opted in', async () => {
    const search = async (
      query: string
    ): Promise<{ text: string; results: Array<Record<string, unknown>> }> => {
      const { json } = await rpcResult(
        {
          jsonrpc: '2.0',
          id: 33,
          method: 'tools/call',
          params: { name: 'search', arguments: { query } },
        },
        undefined,
        AUTH_ADMIN
      );
      const text = (json as { result: { content: Array<{ text: string }> } }).result.content[0]!
        .text;
      return {
        text,
        results: (JSON.parse(text) as { results: Array<Record<string, unknown>> }).results,
      };
    };
    const admin = await search('metrics');
    expect(admin.results).toContainEqual(
      expect.objectContaining({ path: 'admin.getMetrics', requiresApproval: true })
    );
    expect(admin.text).not.toContain('hidden for this connection');

    const debug = await search('debug');
    expect(debug.results).toContainEqual(
      expect.objectContaining({ path: 'debug.getState', requiresApproval: true })
    );
  });

  it('runs the semantic hook once for an empty search on a grant without the admin opt-in', async () => {
    const semanticCandidates = vi.fn(async () => []);
    const handler = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
      semanticCandidates,
    });
    const response = await rpc(
      handler,
      {
        jsonrpc: '2.0',
        id: 34,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'metrics' } },
      },
      AUTH
    );
    expect(response.status).toBe(200);
    // The embedding + Vectorize lookup happen once for the whole search, even
    // though the admin gate hides the query's only match.
    expect(semanticCandidates).toHaveBeenCalledTimes(1);
  });

  it('spends one allowance unit keyed by the grant user and runs the semantic stage', async () => {
    const semanticCandidates = vi.fn(async () => []);
    const limit = vi.fn(async () => ({ success: true }));
    const handler = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
      semanticCandidates,
      searchAllowance: { limit },
    });
    const response = await rpc(
      handler,
      {
        jsonrpc: '2.0',
        id: 35,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'organizations list' } },
      },
      AUTH
    );
    const json = (await response.json()) as { result?: unknown };
    expect('result' in json).toBe(true);
    // The key comes from the verified grant, never from the request body or a
    // caller-supplied header.
    expect(limit).toHaveBeenCalledTimes(1);
    expect(limit).toHaveBeenCalledWith({ key: 'user-1' });
    expect(semanticCandidates).toHaveBeenCalledTimes(1);
  });

  it('answers from the catalog alone once the allowance is spent', async () => {
    const semanticCandidates = vi.fn(async () => [{ path: 'teams.create', score: 0.9 }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const handler = createMcpHandler({
        catalog: testCatalog,
        webBaseUrl: 'https://app.kilo.ai',
        semanticCandidates,
        searchAllowance: { limit: async () => ({ success: false }) },
      });
      const response = await rpc(
        handler,
        {
          jsonrpc: '2.0',
          id: 36,
          method: 'tools/call',
          params: { name: 'search', arguments: { query: 'organizations list' } },
        },
        AUTH
      );
      const json = (await response.json()) as {
        result?: { content: Array<{ text: string }> };
      };
      // Same answer shape and the same catalog hits: the spent allowance
      // removes only the semantic stage.
      const payload = JSON.parse(json.result!.content[0]!.text) as {
        results: Array<{ path: string }>;
      };
      expect(payload.results.map(hit => hit.path)).toContain('organizations.list');
      expect(payload.results.map(hit => hit.path)).not.toContain('teams.create');
      expect(semanticCandidates).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
        event: 'kilo_mcp_search_allowance_exhausted',
        reason: 'allowance_spent',
      });
      // The warning names no account.
      for (const call of warn.mock.calls) {
        expect(String(call[0])).not.toContain('user-1');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('answers without the semantic stage when the allowance check itself fails', async () => {
    const semanticCandidates = vi.fn(async () => []);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const handler = createMcpHandler({
        catalog: testCatalog,
        webBaseUrl: 'https://app.kilo.ai',
        semanticCandidates,
        searchAllowance: {
          limit: async () => {
            throw new Error('rate limit binding unavailable');
          },
        },
      });
      const response = await rpc(
        handler,
        {
          jsonrpc: '2.0',
          id: 37,
          method: 'tools/call',
          params: { name: 'search', arguments: { query: 'organizations list' } },
        },
        AUTH
      );
      const json = (await response.json()) as {
        result?: { content: Array<{ text: string }> };
      };
      const payload = JSON.parse(json.result!.content[0]!.text) as {
        results: Array<{ path: string }>;
      };
      expect(payload.results.map(hit => hit.path)).toContain('organizations.list');
      // The semantic stage is skipped when the allowance check fails, and the
      // search still answers.
      expect(semanticCandidates).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
        event: 'kilo_mcp_search_allowance_failed',
        errorClass: 'error',
      });
      expect(String(warn.mock.calls[0]![0])).not.toContain('rate limit binding unavailable');
    } finally {
      warn.mockRestore();
    }
  });

  it('bounds search allowance failure logs across raw messages and error kinds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const failures: unknown[] = [
        new Error('rate limit binding unavailable for user-1'),
        new Error('x'.repeat(500)),
        Object.assign(new Error('custom'), { name: 'UniqueRuntimeFailureName' }),
        'raw thrown value for user-1',
      ];
      for (const [index, failure] of failures.entries()) {
        const semanticCandidates = vi.fn(async () => [{ path: 'teams.create', score: 0.9 }]);
        const handler = createMcpHandler({
          catalog: testCatalog,
          webBaseUrl: 'https://app.kilo.ai',
          semanticCandidates,
          searchAllowance: {
            limit: async () => {
              throw failure;
            },
          },
        });
        const response = await rpc(
          handler,
          {
            jsonrpc: '2.0',
            id: 100 + index,
            method: 'tools/call',
            params: { name: 'search', arguments: { query: 'organizations list' } },
          },
          AUTH
        );
        const json = (await response.json()) as {
          result?: { content: Array<{ text: string }> };
        };
        const payload = JSON.parse(json.result!.content[0]!.text) as {
          results: Array<{ path: string }>;
        };
        // The catalog fallback still answers, and the semantic stage is skipped.
        expect(payload.results.map(hit => hit.path)).toContain('organizations.list');
        expect(payload.results.map(hit => hit.path)).not.toContain('teams.create');
        expect(semanticCandidates).not.toHaveBeenCalled();
      }
      const logs = warn.mock.calls.map(call => String(call[0]));
      expect(logs.every(log => !log.includes('user-1'))).toBe(true);
      expect(logs.every(log => !log.includes('rate limit binding unavailable'))).toBe(true);
      expect(logs.every(log => !log.includes('UniqueRuntimeFailureName'))).toBe(true);
      expect(logs.every(log => !log.includes('raw thrown value'))).toBe(true);
      expect(logs.map(log => JSON.parse(log))).toEqual([
        { event: 'kilo_mcp_search_allowance_failed', errorClass: 'error' },
        { event: 'kilo_mcp_search_allowance_failed', errorClass: 'error' },
        { event: 'kilo_mcp_search_allowance_failed', errorClass: 'unknown' },
        { event: 'kilo_mcp_search_allowance_failed', errorClass: 'non_error' },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps an over-cap search payload parseable JSON instead of cutting it mid-token', async () => {
    // Every hit now carries its full input schema, so a result set can exceed
    // the cap the call tool already enforces. A lone hit whose schema alone
    // passes the cap must still yield valid JSON: the hit is dropped and the
    // payload says so, never left as text cut at a byte boundary.
    const big = 'z'.repeat(20_000);
    const blobCatalog: Catalog = {
      'blob.get': {
        path: 'blob.get',
        kind: 'query',
        summary: 'Get the stored blob.',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { blob: { type: 'string', examples: [big] } },
        },
        tags: ['blob'],
        searchBlob: 'blob.get Get the stored blob. blob get',
      },
    };
    const response = await rpc(
      createMcpHandler({ catalog: blobCatalog, webBaseUrl: 'https://app.kilo.ai' }),
      {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'stored blob' } },
      }
    );
    const result = (
      (await response.json()) as {
        result: {
          content: Array<{ text: string }>;
          structuredContent?: Record<string, unknown>;
          _meta?: Record<string, unknown>;
        };
      }
    ).result;
    expect(result._meta?.['ai.kilo/truncated']).toBe(true);
    expect('truncated' in result).toBe(false);
    expect(new TextEncoder().encode(result.content[0]!.text).byteLength).toBeLessThanOrEqual(
      16 * 1024
    );
    // Parseable, unlike a payload cut at a byte boundary.
    const payload = JSON.parse(result.content[0]!.text) as {
      results: Array<{ path: string }>;
      truncated: boolean;
      message: string;
    };
    expect(result.structuredContent).toEqual(payload);
    expect(payload.truncated).toBe(true);
    expect(payload.results).toEqual([]);
    expect(payload.message).toContain('Dropped 1 of 1');
  });

  it('drops only the lowest-ranked hits when part of the results fit', async () => {
    // Three equally scored hits (ties break by path ascending) of ~6 KB each:
    // the top two fit under the cap, the third does not, so the payload must
    // keep blob.alpha and blob.beta and report the one dropped.
    const filler = 'z'.repeat(6_000);
    const row = (path: string): Catalog[string] => ({
      path,
      kind: 'query',
      summary: 'Get the stored blob.',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { blob: { type: 'string', examples: [filler] } },
      },
      tags: ['blob'],
      searchBlob: `${path} Get the stored blob. stored blob`,
    });
    const catalog: Catalog = {
      'blob.alpha': row('blob.alpha'),
      'blob.beta': row('blob.beta'),
      'blob.gamma': row('blob.gamma'),
    };
    const response = await rpc(createMcpHandler({ catalog, webBaseUrl: 'https://app.kilo.ai' }), {
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'stored blob' } },
    });
    const result = (
      (await response.json()) as {
        result: { content: Array<{ text: string }>; _meta?: Record<string, unknown> };
      }
    ).result;
    expect(result._meta?.['ai.kilo/truncated']).toBe(true);
    const text = result.content[0]!.text;
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(16 * 1024);
    const payload = JSON.parse(text) as {
      results: Array<{ path: string; inputSchema: Record<string, unknown> }>;
      truncated: boolean;
      message: string;
    };
    expect(payload.results.map(hit => hit.path)).toEqual(['blob.alpha', 'blob.beta']);
    // Kept hits are whole rows, schema included.
    expect(payload.results[1]!.inputSchema).toEqual(catalog['blob.beta']!.inputSchema);
    expect(payload.message).toContain('Dropped 1 of 3');
  });

  it('rejects a query longer than the published maximum', async () => {
    const semanticCandidates = vi.fn(async () => []);
    const searchAllowance = { limit: vi.fn(async () => ({ success: true })) };
    const handler = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
      semanticCandidates,
      searchAllowance,
    });
    const response = await rpc(handler, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'z'.repeat(MAX_SEARCH_QUERY_LENGTH + 1) } },
    });
    const error = toolErrorOf((await response.json()) as Record<string, unknown>);
    expect(error.code).toBe(-32602);
    expect(error.message).toContain(`at most ${MAX_SEARCH_QUERY_LENGTH} characters`);
    // A rejected query spends no allowance unit and starts no search pass.
    expect(semanticCandidates).not.toHaveBeenCalled();
    expect(searchAllowance.limit).not.toHaveBeenCalled();
  });

  it('accepts a query at the maximum length and echoes it inside the payload cap', async () => {
    const query = 'z'.repeat(MAX_SEARCH_QUERY_LENGTH);
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'search', arguments: { query } },
    });
    const result = (json as { result: { content: Array<{ text: string }>; truncated?: boolean } })
      .result;
    expect(result.truncated).toBeUndefined();
    expect(new TextEncoder().encode(result.content[0]!.text).byteLength).toBeLessThanOrEqual(
      16 * 1024
    );
    const payload = JSON.parse(result.content[0]!.text) as { results: unknown[]; message: string };
    expect(payload.results).toEqual([]);
    expect(payload.message).toContain('No endpoints matched');
    expect(payload.message).toContain(query);
  });

  it('does not mark a small search payload truncated', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'organizations list' } },
    });
    const result = (json as { result: { content: Array<{ text: string }>; truncated?: boolean } })
      .result;
    expect(result.truncated).toBeUndefined();
    // The payload stays parseable JSON, so the agent can build the call.
    const payload = JSON.parse(result.content[0]!.text) as { results: unknown[] };
    expect(payload.results.length).toBeGreaterThan(0);
  });

  it('caps an over-cap search while serializing each hit once and bounding encoding work', () => {
    const filler = 'z'.repeat(800);
    const results: SearchResult[] = Array.from({ length: 50 }, (_, index) => ({
      path: `blob.${String(index).padStart(2, '0')}`,
      kind: 'query',
      summary: 'Get the stored blob.',
      tags: ['blob'],
      score: 1,
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { blob: { type: 'string', examples: [filler] } },
      },
    }));
    const serializedCounts = new Array<number>(results.length).fill(0);
    results.forEach((hit, index) => {
      Object.defineProperty(hit, 'toJSON', {
        enumerable: false,
        value() {
          serializedCounts[index] = (serializedCounts[index] ?? 0) + 1;
          return this;
        },
      });
    });

    const globalScope = globalThis as unknown as { TextEncoder: typeof TextEncoder };
    const OriginalTextEncoder = globalScope.TextEncoder;
    let encoderConstructions = 0;
    class CountingTextEncoder extends OriginalTextEncoder {
      constructor() {
        super();
        encoderConstructions += 1;
      }
    }
    globalScope.TextEncoder = CountingTextEncoder;
    const encodeSpy = vi.spyOn(OriginalTextEncoder.prototype, 'encode');
    let capped: ReturnType<typeof cappedSearchResults> | null = null;
    let serializedDuringCall: number[] = [];
    let encodedBytes = 0;
    try {
      capped = cappedSearchResults(results);
      serializedDuringCall = [...serializedCounts];
      encodedBytes = encodeSpy.mock.results.reduce((sum, result) => {
        if (result.type !== 'return') return sum;
        return sum + (result.value as Uint8Array).byteLength;
      }, 0);
    } finally {
      encodeSpy.mockRestore();
      globalScope.TextEncoder = OriginalTextEncoder;
    }
    if (capped === null) throw new Error('search capping did not return a result');

    expect(serializedDuringCall.every(count => count <= 1)).toBe(true);
    expect(serializedDuringCall.some(count => count === 1)).toBe(true);
    expect(encodedBytes).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(capped.truncated).toBe(true);
    const payload = capped.payload as {
      results: SearchResult[];
      truncated: true;
      message: string;
    };
    expect(payload).toEqual(JSON.parse(capped.text));
    expect(capped.text).toBe(JSON.stringify(payload));
    expect(payload.results.length).toBeGreaterThan(0);
    expect(payload.results.length).toBeLessThan(results.length);
    expect(payload.results.map(hit => hit.path)).toEqual(
      results.slice(0, payload.results.length).map(hit => hit.path)
    );
    const dropped = results.length - payload.results.length;
    expect(payload.message).toContain(`Dropped ${dropped} of ${results.length}`);

    const encoder = new OriginalTextEncoder();
    expect(encoder.encode(capped.text).byteLength).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    const nextPayload = {
      results: results.slice(0, payload.results.length + 1),
      truncated: true,
      message: `Dropped ${dropped - 1} of ${results.length} results to stay within the ${MAX_RESULT_BYTES}-byte tool-result cap. Use a narrower query or a lower "limit" to see them.`,
    };
    expect(encoder.encode(JSON.stringify(nextPayload)).byteLength).toBeGreaterThan(
      MAX_RESULT_BYTES
    );
    expect(encoderConstructions).toBe(0);
  });
});

describe('tools/call call', () => {
  it('happy: forwards the props Kilo bearer and organization header to apps/web', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: { balance: 42 } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      fetchImpl
    );
    const text = (json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    expect(text).toBe('{"balance":42}');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://app.kilo.ai/api/trpc/organizations.list');
    expect(init.method).toBe('GET');
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer kilo-token');
    expect(headers[ORGANIZATION_ID_HEADER]).toBe('org-1');
  });

  it('happy: applies a mutation with one POST upstream and returns the upstream data', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: { id: 'team-1' } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'teams.create', input: { name: 'core' } } },
      },
      fetchImpl
    );
    const text = (json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    expect(text).toBe('{"id":"team-1"}');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://app.kilo.ai/api/trpc/teams.create');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(init.body).toBe('{"name":"core"}');
  });

  it('happy: a void mutation ({"result":{}}) is a success, not an error', async () => {
    // A void procedure (the real agentProfiles.bindToRepo/unbindRepo) serializes
    // to `{"result":{}}`; reporting an error would tell the agent the write
    // failed when it landed.
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'cliSessions.revokeAll' } },
      },
      fetchImpl
    );
    expect((json as { error?: unknown }).error).toBeUndefined();
    const text = (json as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    expect(text).toBe('null');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://app.kilo.ai/api/trpc/cliSessions.revokeAll');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
  });

  it('a query path still goes out as GET with no body', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    await rpcResult(
      {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      fetchImpl
    );
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
  });

  it('non-retryable: schema-invalid mutation input lists violations with no upstream request', async () => {
    const fetchImpl = vi.fn();
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'teams.create', input: { name: '' } } },
      },
      fetchImpl
    );
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32602);
    expect(error.message).toContain('name');
    expect(error.message).toContain('minLength');
    expect(error.message).not.toContain('may or may not');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('non-retryable: a mutation path absent from the catalog is Unknown path with no upstream request', async () => {
    const fetchImpl = vi.fn();
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'teams.delete' } },
      },
      fetchImpl
    );
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32602);
    expect(error.message).toContain('Unknown path');
    expect(error.message).not.toContain('may or may not');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a caller-supplied organization header never overrides the grant props', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const handler = vi.fn(makeHandler(fetchImpl));
    const response = await rpc(
      handler,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      AUTH,
      { [ORGANIZATION_ID_HEADER]: 'org-attacker', Authorization: 'Bearer caller-mcp-token' }
    );
    expect(response.status).toBe(200);
    expect(handler.mock.calls[0]?.[0].headers.get(ORGANIZATION_ID_HEADER)).toBe('org-attacker');
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)[ORGANIZATION_ID_HEADER]).toBe('org-1');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer kilo-token');
  });

  it('non-retryable: unknown path is a SEP-1303 tool error before any upstream request', async () => {
    const fetchImpl = vi.fn();
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'nope.goes.here' } },
      },
      fetchImpl
    );
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32602);
    expect(error.message).toMatch(/catalog/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('non-retryable: schema-invalid input is a SEP-1303 tool error listing violations, no upstream', async () => {
    const fetchImpl = vi.fn();
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'cliSessions.search', input: { query: 12 } } },
      },
      fetchImpl
    );
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32602);
    expect(error.message).toContain('query');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('non-retryable: a guarded path is refused locally for a grant that did not opt in, no upstream', async () => {
    const fetchImpl = vi.fn();
    for (const path of ['admin.getMetrics', 'debug.getState']) {
      const { json } = await rpcResult(
        {
          jsonrpc: '2.0',
          id: 28,
          method: 'tools/call',
          params: { name: 'call', arguments: { path } },
        },
        fetchImpl
      );
      const error = toolErrorOf(json);
      expect(error.code).toBe(-32602);
      expect(error.message).toBe(
        `"${path}" is an admin or debug endpoint. Reconnect the Kilo MCP server and tick "Enable admin and debug actions" at sign-in to allow admin and debug actions.`
      );
      expect(error.message).not.toContain('queue');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('non-retryable: an opted-in grant is refused by call too, pointing at call_protected, no upstream', async () => {
    const fetchImpl = vi.fn();
    for (const path of ['admin.getMetrics', 'debug.getState']) {
      const response = await rpc(
        makeHandler(fetchImpl),
        {
          jsonrpc: '2.0',
          id: 28,
          method: 'tools/call',
          params: { name: 'call', arguments: { path } },
        },
        AUTH_ADMIN
      );
      const error = toolErrorOf((await response.json()) as Record<string, unknown>);
      expect(error.code).toBe(-32602);
      expect(error.message).toBe(
        `"${path}" is an admin or debug endpoint. Use the call_protected tool, then submit_otp with the code from your authenticator app, to run it.`
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('call_protected refuses an unknown path, an unguarded row and a schema-invalid input locally', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore();
    const handler = protectedHandler({ requests, fetchImpl });
    const refusal = async (
      path: string,
      input?: unknown
    ): Promise<{ code: number; message: string }> => {
      const response = await rpc(
        handler,
        {
          jsonrpc: '2.0',
          id: 29,
          method: 'tools/call',
          params: {
            name: 'call_protected',
            arguments: input === undefined ? { path } : { path, input },
          },
        },
        AUTH_ADMIN
      );
      return toolErrorOf((await response.json()) as Record<string, unknown>);
    };

    const unknown = await refusal('nope.goes.here');
    expect(unknown.code).toBe(-32602);
    expect(unknown.message).toMatch(/Unknown path/);

    const unguarded = await refusal('organizations.list');
    expect(unguarded.code).toBe(-32602);
    expect(unguarded.message).toBe(
      '"organizations.list" is not an admin or debug endpoint. Use the call tool for it.'
    );

    const invalid = await refusal('debug.echoText', 5);
    expect(invalid.code).toBe(-32602);
    expect(invalid.message).toContain('does not match the published schema');

    expect(requests.created).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('call_protected records an admin call and returns otp_required with zero fetches', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({
      id: 'req-42',
      expiresAt: '2026-09-16T00:05:00.000Z',
    });
    const response = await rpc(
      protectedHandler({ requests, fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'call_protected', arguments: { path: 'admin.getMetrics' } },
      },
      AUTH_ADMIN
    );
    const text = ((await response.json()) as { result: { content: Array<{ text: string }> } })
      .result.content[0]!.text;
    expect(JSON.parse(text)).toEqual({
      status: 'otp_required',
      request_id: 'req-42',
      expires_at: '2026-09-16T00:05:00.000Z',
      message:
        'Approval required: ask the user to read the current code from their authenticator app, then call submit_otp with this request_id and that code. The request expires at 2026-09-16T00:05:00.000Z.',
    });
    expect(requests.created[0]).toMatchObject({
      sessionId: 'session-1',
      path: 'admin.getMetrics',
      kind: 'admin',
      inputJson: null,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('call_protected records a debug call as kind debug with the reviewed input and no upstream', async () => {
    const fetchImpl = vi.fn();
    const requests = fakeRequestsStore({ id: 'req-dbg' });
    const response = await rpc(
      protectedHandler({ requests, fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'call_protected', arguments: { path: 'debug.getState' } },
      },
      AUTH_ADMIN
    );
    const text = ((await response.json()) as { result: { content: Array<{ text: string }> } })
      .result.content[0]!.text;
    expect(JSON.parse(text)).toMatchObject({ status: 'otp_required', request_id: 'req-dbg' });
    expect(requests.created[0]).toMatchObject({
      path: 'debug.getState',
      kind: 'debug',
      inputJson: null,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('non-retryable: an opted-in guarded call without the request store never fails open', async () => {
    const fetchImpl = vi.fn();
    const response = await rpc(
      protectedHandler({ fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'call_protected', arguments: { path: 'admin.getMetrics' } },
      },
      AUTH_ADMIN
    );
    const error = toolErrorOf((await response.json()) as Record<string, unknown>);
    expect(error.code).toBe(-32000);
    expect(error.data).toMatchObject({ path: 'admin.getMetrics', retryable: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('retryable: an upstream tRPC error becomes a SEP-1303 tool error carrying code and httpStatus, and a corrected retry succeeds', async () => {
    const failing = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              message: 'You are not signed in',
              code: -32001,
              data: { code: 'UNAUTHORIZED', httpStatus: 401 },
            },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        )
    );
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      failing
    );
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32000);
    expect(error.message).toBe('You are not signed in');
    expect(error.data).toMatchObject({ trpcCode: 'UNAUTHORIZED', httpStatus: 401 });

    const retry = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: [{ id: 'org-1' }] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const ok = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      retry
    );
    expect('result' in (ok.json as Record<string, unknown>)).toBe(true);
  });

  it('truncates results over 16 KiB with a marker and _meta truncation metadata', async () => {
    const big = 'y'.repeat(20_000);
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: { blob: big } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const { json } = await rpcResult(
      {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      fetchImpl
    );
    const result = (
      json as { result: { content: Array<{ text: string }>; _meta?: Record<string, unknown> } }
    ).result;
    expect(result._meta?.['ai.kilo/truncated']).toBe(true);
    expect('truncated' in result).toBe(false);
    expect(result.content[0]!.text.endsWith('[truncated]')).toBe(true);
    expect(new TextEncoder().encode(result.content[0]!.text).byteLength).toBeLessThanOrEqual(
      16 * 1024
    );
  });
});

describe('tools/call submit_otp', () => {
  async function submit(
    handler: ReturnType<typeof createMcpHandler>,
    args: Record<string, unknown>,
    auth: ForwardedAuth = AUTH_ADMIN
  ): Promise<{ response: Response; json: Record<string, unknown> }> {
    const response = await rpc(
      handler,
      {
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: { name: 'submit_otp', arguments: args },
      },
      auth
    );
    return { response, json: (await response.json()) as Record<string, unknown> };
  }

  it('maps every OtpSubmitOutcome to its own refusal copy', async () => {
    const cases: Array<[OtpSubmitOutcome, string]> = [
      [
        { status: 'not_pending' },
        'This request is no longer pending. Start a new admin or debug call with call_protected.',
      ],
      [
        { status: 'expired' },
        'This request expired. Start a new admin or debug call with call_protected.',
      ],
      [
        { status: 'invalidated' },
        'This request was cancelled after too many incorrect codes. Start a new admin or debug call with call_protected.',
      ],
      [
        { status: 'bad_code', attemptsRemaining: 4 },
        'That code is not valid. Check your authenticator app and try again. 4 attempts remaining.',
      ],
      [
        { status: 'reused_code' },
        'That code was already used. Ask the user for the next code from their authenticator app, then submit it again.',
      ],
      [
        { status: 'no_authenticator' },
        'No authenticator is registered for this Kilo account. Reconnect the Kilo MCP server and add your authenticator at sign-in.',
      ],
      [
        { status: 'locked', retryAfterSeconds: 900 },
        'Too many incorrect codes were submitted for this Kilo account. Try again in 15 minutes, then start a new admin or debug call with call_protected.',
      ],
      [
        { status: 'locked', retryAfterSeconds: 20 },
        'Too many incorrect codes were submitted for this Kilo account. Try again in 1 minute, then start a new admin or debug call with call_protected.',
      ],
    ];
    for (const [outcome, message] of cases) {
      const requests = fakeRequestsStore({ outcome });
      const fetchImpl = adminCheckFetch(true);
      const { json } = await submit(protectedHandler({ requests, fetchImpl }), {
        request_id: 'req-1',
        otp: '123456',
      });
      const error = toolErrorOf(json);
      expect(error.code).toBe(-32602);
      expect(error.message).toBe(message);
      // The wrong-code refusal states the attempts without the code.
      expect(JSON.stringify(json)).not.toContain('123456');
      // No outcome other than `ok` runs the recorded call.
      expect(calledUrls(fetchImpl).filter(url => url.includes('/api/trpc/debug'))).toHaveLength(0);
      expect(calledUrls(fetchImpl).filter(url => url.includes('/api/trpc/admin'))).toHaveLength(0);
    }
  });

  it('answers the uniform no-longer-pending refusal for a gone request and checks nothing else', async () => {
    const requests = fakeRequestsStore({ peek: 'gone' });
    const fetchImpl = adminCheckFetch(true);
    const { json } = await submit(protectedHandler({ requests, fetchImpl }), {
      request_id: 'never-issued',
      otp: '123456',
    });
    expect(toolErrorOf(json).message).toBe(
      'This request is no longer pending. Start a new admin or debug call with call_protected.'
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a locked account before spending an upstream admin re-check', async () => {
    const requests = fakeRequestsStore({
      peek: { status: 'locked', retryAfterSeconds: 900 },
    });
    const fetchImpl = adminCheckFetch(true);
    const { json } = await submit(protectedHandler({ requests, fetchImpl }), {
      request_id: 'req-1',
      otp: '123456',
    });
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32602);
    expect(error.message).toBe(
      'Too many incorrect codes were submitted for this Kilo account. Try again in 15 minutes, then start a new admin or debug call with call_protected.'
    );
    // The account-wide lock is consulted at peek, before the live admin check,
    // so a locked account spends no upstream request on a guess.
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('non-retryable: an admin who lost the role cannot run an already-pending request', async () => {
    const requests = fakeRequestsStore({
      outcome: { status: 'ok', path: 'admin.getMetrics', inputJson: null },
    });
    const fetchImpl = adminCheckFetch(false);
    const { json } = await submit(protectedHandler({ requests, fetchImpl }), {
      request_id: 'req-1',
      otp: '123456',
    });
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32602);
    expect(error.message).toBe(
      'Your Kilo account does not have admin access, so this admin or debug call cannot run. Reconnect the Kilo MCP server if that is unexpected.'
    );
    expect(calledUrls(fetchImpl).filter(url => url.includes('/api/trpc/admin'))).toHaveLength(0);
  });

  it('retryable: a thrown admin check refuses without running the call', async () => {
    const requests = fakeRequestsStore({
      outcome: { status: 'ok', path: 'admin.getMetrics', inputJson: null },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('user.getMe upstream unreachable');
    });
    const { json } = await submit(protectedHandler({ requests, fetchImpl }), {
      request_id: 'req-1',
      otp: '123456',
    });
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32000);
    expect(error.message).toBe(
      'Could not check admin access for this admin or debug call. Retry; if it keeps failing, reconnect the Kilo MCP server.'
    );
    expect(calledUrls(fetchImpl).filter(url => url.includes('/api/trpc/admin'))).toHaveLength(0);
  });

  it('fails closed when the pending-request store is missing', async () => {
    const fetchImpl = adminCheckFetch(true);
    const { json } = await submit(protectedHandler({ fetchImpl }), {
      request_id: 'req-1',
      otp: '123456',
    });
    const error = toolErrorOf(json);
    expect(error.code).toBe(-32000);
    expect(error.data).toMatchObject({ retryable: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a submit that tries to change the reviewed payload', async () => {
    for (const args of [
      { request_id: 'req-1', otp: '123456', path: 'admin.getMetrics' },
      { request_id: 'req-1', otp: '123456', input: { verbose: true } },
    ]) {
      const { json } = await submit(protectedHandler({ requests: fakeRequestsStore() }), args);
      const error = toolErrorOf(json);
      expect(error.code).toBe(-32602);
      expect(error.message).toContain('Invalid submit_otp arguments');
    }
  });

  it('on ok runs the recorded path exactly once and returns the upstream result', async () => {
    const requests = fakeRequestsStore({
      outcome: { status: 'ok', path: 'debug.getState', inputJson: null },
    });
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (requestUrl(input).includes('/api/trpc/user.getMe')) {
        return Response.json({ result: { data: { isAdmin: true } } });
      }
      return Response.json({ result: { data: { ok: true } } });
    });
    const { json } = await submit(protectedHandler({ requests, fetchImpl }), {
      request_id: 'req-1',
      otp: '123456',
    });
    const text = (json['result'] as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toBe('{"ok":true}');

    const urls = calledUrls(fetchImpl);
    expect(urls.filter(url => url.includes('/api/trpc/debug.getState'))).toHaveLength(1);
    expect(urls.filter(url => url.includes('/api/trpc/user.getMe'))).toHaveLength(1);
    // The admin re-check forwards the grant's Kilo bearer exactly once.
    const meCall = fetchImpl.mock.calls.find(call => requestUrl(call[0]).includes('user.getMe'));
    const meHeaders = (meCall?.[1]?.headers ?? {}) as Record<string, string>;
    expect(meHeaders['Authorization']).toBe('Bearer kilo-token');
  });

  it('forwards trace context from params._meta to the live admin re-check hop', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'kilo=1';
    const baggage = 'tenant=fixture';
    const requests = fakeRequestsStore({
      outcome: { status: 'ok', path: 'debug.getState', inputJson: null },
    });
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      if (requestUrl(input).includes('/api/trpc/user.getMe')) {
        return Response.json({ result: { data: { isAdmin: true } } });
      }
      return Response.json({ result: { data: { ok: true } } });
    });
    const response = await rpc(
      protectedHandler({ requests, fetchImpl }),
      {
        jsonrpc: '2.0',
        id: 51,
        method: 'tools/call',
        params: {
          name: 'submit_otp',
          arguments: { request_id: 'req-1', otp: '123456' },
          _meta: { traceparent, tracestate, baggage },
        },
      },
      AUTH_ADMIN
    );
    expect(response.status).toBe(200);

    const meCall = fetchImpl.mock.calls.find(call => requestUrl(call[0]).includes('user.getMe'));
    expect(meCall).toBeDefined();
    const meHeaders = (meCall![1]?.headers ?? {}) as Record<string, string>;
    expect(meHeaders['traceparent']).toBe(traceparent);
    expect(meHeaders['tracestate']).toBe(tracestate);
    expect(meHeaders['baggage']).toBe(baggage);

    const debugCall = fetchImpl.mock.calls.find(call =>
      requestUrl(call[0]).includes('/api/trpc/debug')
    );
    expect(debugCall).toBeDefined();
    const debugHeaders = (debugCall![1]?.headers ?? {}) as Record<string, string>;
    expect(debugHeaders['traceparent']).toBe(traceparent);
    expect(debugHeaders['tracestate']).toBe(tracestate);
  });

  it('never puts the submitted code in a response body, an analytics event or a log line', async () => {
    const code = '919191';
    const events: unknown[] = [];
    const analytics: McpAnalytics = {
      sessionStarted: () => {},
      toolCalled: input => {
        events.push(input);
      },
      searchPerformed: () => {},
      callRejected: input => {
        events.push(input);
      },
      oauthSignIn: () => {},
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const requests = fakeRequestsStore({ outcome: { status: 'bad_code', attemptsRemaining: 4 } });
      const { json } = await submit(
        protectedHandler({ requests, fetchImpl: adminCheckFetch(true), analytics }),
        { request_id: 'req-1', otp: code }
      );
      expect(JSON.stringify(json)).not.toContain(code);
      expect(events.length).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toContain(code);
      for (const spy of [log, errorLog]) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(code);
        }
      }
    } finally {
      log.mockRestore();
      errorLog.mockRestore();
    }
  });
});

/**
 * The library transport: `@cloudflare/workers-oauth-provider` owns /mcp auth.
 * A request without a bearer never reaches the API handler.
 */
describe('OAuthProvider transport (library auth)', () => {
  afterEach(() => {
    clearKiloSessionTokenCache();
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
    'emits anonymous OAuth error analytics without changing the response (capture fails: %s)',
    async captureFails => {
      const captures: Record<string, unknown>[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL, init: RequestInit = {}) => {
          // The provider resolves the bearer as a Kilo session token via
          // apps/web first; a 401 keeps it an invalid token without a capture.
          if (String(input).includes('/api/user')) return new Response(null, { status: 401 });
          const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<
            string,
            unknown
          >;
          captures.push(...(body['batch'] as Array<Record<string, unknown>>));
          if (captureFails) throw new Error('capture unavailable');
          return Response.json({});
        })
      );
      const promises: Promise<unknown>[] = [];
      const response = await worker.fetch(
        new Request('https://kilo-mcp.test/mcp', { headers: { Authorization: 'Bearer forged' } }),
        {
          NEXT_PUBLIC_POSTHOG_KEY: 'phc_test',
          OAUTH_KV: { get: async () => null },
        } as unknown as Env,
        { ...TEST_CTX, waitUntil: promise => promises.push(promise) }
      );
      expect(response.status).toBe(401);
      await Promise.all(promises);
      expect(captures).toHaveLength(1);
      expect(captures[0]).toMatchObject({
        event: 'kilo_mcp_oauth_sign_in_failed',
        distinct_id: ANONYMOUS_DISTINCT_ID,
        properties: { phase: 'failed', reason: 'invalid_token', $process_person_profile: false },
      });
      expect(JSON.stringify(captures)).not.toContain('forged');
    }
  );

  it('keeps concurrent provider errors bound to their own request analytics', async () => {
    const captures: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        if (String(input).includes('/api/user')) return new Response(null, { status: 401 });
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<
          string,
          unknown
        >;
        const batch = body['batch'] as Array<Record<string, unknown>>;
        captures.push({ api_key: body['api_key'], events: batch });
        return Response.json({});
      })
    );
    const pending = [[], []] as Promise<unknown>[][];
    await Promise.all(
      pending.map(async (promises, index) => {
        const response = await worker.fetch(
          new Request('https://kilo-mcp.test/mcp', { headers: { Authorization: 'Bearer forged' } }),
          {
            NEXT_PUBLIC_POSTHOG_KEY: `phc_request_${index}`,
            OAUTH_KV: { get: async () => null },
          } as unknown as Env,
          { ...TEST_CTX, waitUntil: promise => promises.push(promise) }
        );
        expect(response.status).toBe(401);
        expect(promises).toHaveLength(1);
        await Promise.all(promises);
      })
    );
    expect(captures.map(capture => capture['api_key']).sort()).toEqual([
      'phc_request_0',
      'phc_request_1',
    ]);
    for (const capture of captures) {
      expect(capture['events']).toHaveLength(1);
    }
  });

  it('binds an externally validated session token to the request-origin resource', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 'user-session' }))
    );
    const resolved = await resolveExternalToken({
      token: 'kilo-session-token',
      request: new Request('https://kilo-mcp.test/mcp', { method: 'POST' }),
      env: { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
    });
    expect(resolved?.audience).toBe('https://kilo-mcp.test/mcp');
  });

  it('forwards inbound W3C trace context from resolveExternalToken to /api/user', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'vendor=value';
    const baggage = 'tenant=abc';
    let captured: Headers | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        captured = new Headers(init?.headers);
        return Response.json({ id: 'user-session' });
      })
    );
    const resolved = await resolveExternalToken({
      token: 'kilo-session-token',
      request: new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { traceparent, tracestate, baggage },
      }),
      env: { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
    });
    expect(resolved?.audience).toBe('https://kilo-mcp.test/mcp');
    expect(captured?.get('traceparent')).toBe(traceparent);
    expect(captured?.get('tracestate')).toBe(tracestate);
    expect(captured?.get('baggage')).toBe(baggage);
  });

  it('drops malformed inbound trace context in resolveExternalToken', async () => {
    let captured: Headers | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        captured = new Headers(init?.headers);
        return Response.json({ id: 'user-session' });
      })
    );
    await resolveExternalToken({
      token: 'kilo-session-token',
      request: new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          traceparent: '00-not-valid',
          tracestate: 'vendor=value',
          baggage: 'tenant=abc',
        },
      }),
      env: { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
    });
    expect(captured?.get('traceparent')).toBeNull();
    expect(captured?.get('tracestate')).toBeNull();
    expect(captured?.get('baggage')).toBeNull();
  });

  it('GET /mcp with no bearer returns the library RFC 9728 challenge', async () => {
    const response = await worker.fetch(
      new Request('https://kilo-mcp.test/mcp', { method: 'GET' }),
      {} as Env,
      TEST_CTX
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="OAuth", resource_metadata="https://kilo-mcp.test/.well-known/oauth-protected-resource/mcp", scope="mcp"'
    );
  });

  it('POST /mcp with no bearer is challenged before any handler runs', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await worker.fetch(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
      {} as Env,
      TEST_CTX
    );
    expect(response.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('accepts the signed-in app session token as the MCP credential', async () => {
    const upstream = vi.fn(async (input: string | URL, _init?: RequestInit) => {
      if (String(input).includes('/api/user')) return Response.json({ id: 'user-session' });
      return new Response('unexpected', { status: 500 });
    });
    vi.stubGlobal('fetch', upstream);
    const response = await worker.fetch(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { ...JSON_HEADERS, Authorization: 'Bearer kilo-session-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      {
        WEB_BASE_URL: 'https://app.kilo.ai',
        OAUTH_KV: { get: async () => null },
      } as unknown as Env,
      { ...TEST_CTX }
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools.map(tool => tool.name)).toEqual(['search', 'call', 'send_feedback']);

    // apps/web is the trust anchor: the verification request carried the bearer.
    const verification = upstream.mock.calls.find(call => String(call[0]).includes('/api/user'));
    expect(verification).toBeDefined();
    expect(new Headers(verification?.[1]?.headers).get('Authorization')).toBe(
      'Bearer kilo-session-token'
    );
  });

  it('forwards inbound W3C trace context on apiHandler authority re-verification', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'vendor=value';
    const baggage = 'tenant=abc';
    const authority = {
      version: 1,
      ownerId: 'user-session',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    };
    const cloudToken = `header.${btoa(JSON.stringify({ cloudAgentAuthority: authority }))}.fixture`;
    let captured: Headers | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (String(input).includes('/api/user')) {
          captured = new Headers(init?.headers);
          return Response.json({ id: authority.ownerId, cloudAgentAuthority: authority });
        }
        return new Response('unexpected', { status: 500 });
      })
    );
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
      props: {
        kiloUserId: authority.ownerId,
        kiloToken: cloudToken,
        clientId: 'client-1',
        organizationId: null,
      },
    } as unknown as ExecutionContext;
    const response = await apiHandler.fetch!(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          ...JSON_HEADERS,
          Authorization: `Bearer ${cloudToken}`,
          traceparent,
          tracestate,
          baggage,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      ctx
    );
    expect(response.status).toBe(200);
    expect(captured?.get('traceparent')).toBe(traceparent);
    expect(captured?.get('tracestate')).toBe(tracestate);
    expect(captured?.get('baggage')).toBe(baggage);
  });

  it('verifies an external Cloud Agent token only once per MCP request', async () => {
    const authority = {
      version: 1,
      ownerId: 'user-session',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    };
    const cloudToken = `header.${btoa(JSON.stringify({ cloudAgentAuthority: authority }))}.fixture`;
    const upstream = vi.fn(async (input: string | URL) => {
      if (String(input).includes('/api/user')) {
        return Response.json({ id: authority.ownerId, cloudAgentAuthority: authority });
      }
      return new Response('unexpected', { status: 500 });
    });
    vi.stubGlobal('fetch', upstream);
    const response = await worker.fetch(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { ...JSON_HEADERS, Authorization: `Bearer ${cloudToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      {
        WEB_BASE_URL: 'https://app.kilo.ai',
        OAUTH_KV: { get: async () => null },
      } as unknown as Env,
      { ...TEST_CTX }
    );
    expect(response.status).toBe(200);
    const verifications = upstream.mock.calls.filter(call => String(call[0]).includes('/api/user'));
    expect(verifications).toHaveLength(1);
  });

  it('OPTIONS /mcp preflight is answered by the library with CORS headers', async () => {
    const response = await worker.fetch(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'OPTIONS',
        headers: { Origin: 'https://client.test' },
      }),
      {} as Env,
      TEST_CTX
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://client.test');
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });
});

/** The API handler: identity comes only from the decrypted grant props. */
describe('api handler (props-based auth)', () => {
  afterEach(() => {
    clearKiloSessionTokenCache();
    vi.unstubAllGlobals();
  });

  function apiContext(props?: Partial<GrantProps>): {
    ctx: ExecutionContext;
    promises: Promise<unknown>[];
  } {
    const promises: Promise<unknown>[] = [];
    return {
      promises,
      ctx: {
        waitUntil: (promise: Promise<unknown>) => {
          promises.push(promise);
        },
        passThroughOnException: () => {},
        ...(props ? { props } : {}),
      } as unknown as ExecutionContext,
    };
  }

  /**
   * An env whose KILO_MCP_OAUTH_STORE namespace records created protected
   * requests and scripts what `submit_otp` finds. `getByName` returns the DO
   * stub the worker asks for.
   */
  function envWithProtectedStore(
    created: Array<Record<string, unknown>>,
    options?: { peek?: 'pending' | 'gone'; outcome?: OtpSubmitOutcome }
  ): Env {
    return {
      WEB_BASE_URL: 'https://app.kilo.ai',
      KILO_MCP_OAUTH_STORE: {
        getByName: () => ({
          async createProtectedRequest(input: Record<string, unknown>) {
            created.push(input);
            return { id: 'req-api', expiresAt: '2026-09-16T00:05:00.000Z' };
          },
          async peekProtectedRequest() {
            return options?.peek === 'gone' ? { status: 'gone' } : { status: 'pending' };
          },
          async verifyOtpAndClaim() {
            return options?.outcome ?? { status: 'not_pending' };
          },
        }),
      },
    } as unknown as Env;
  }

  it('forwards the grant Kilo token and organization to apps/web', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const upstream = vi.fn(async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return Response.json({ result: { data: { ok: true } } });
    });
    vi.stubGlobal('fetch', upstream);
    const { ctx } = apiContext({
      kiloUserId: 'user-9',
      organizationId: 'org-9',
      kiloToken: 'kilo-9',
      clientId: 'client-9',
    });
    const response = await apiHandler.fetch!(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'call', arguments: { path: 'organizations.list' } },
        }),
      }),
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      ctx
    );
    expect(response.status).toBe(200);
    const trpc = calls.find(call => call.url.includes('/api/trpc/'));
    expect(trpc?.headers['Authorization']).toBe('Bearer kilo-9');
    expect(trpc?.headers[ORGANIZATION_ID_HEADER]).toBe('org-9');
  });

  /**
   * A real admin-guarded row in the bundled catalog that takes no input.
   * `organizations.admin.*` paths are excluded from the dump (the generator
   * publishes admin-guarded procedures only under non-internal paths), so an
   * actual catalog row is used to exercise the guard end to end.
   */
  const REAL_ADMIN_PATH = 'debug.handledTrpcError';

  it('refuses a bundled admin path for a grant without the admin opt-in, before any upstream request', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const { ctx } = apiContext({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      kiloToken: 'kilo-1',
      clientId: 'client-1',
    });
    const response = await apiHandler.fetch!(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'call', arguments: { path: REAL_ADMIN_PATH } },
        }),
      }),
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      ctx
    );
    expect(response.status).toBe(200);
    const error = toolErrorOf((await response.json()) as Record<string, unknown>);
    expect(error.code).toBe(-32602);
    expect(error.message).toContain('is an admin or debug endpoint');
    expect(error.message).toContain('Enable admin and debug actions');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('records an opted-in bundled admin path as a protected request through the DO stub, no upstream', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const created: Array<Record<string, unknown>> = [];
    const { ctx } = apiContext({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      kiloToken: 'kilo-1',
      clientId: 'client-1',
      adminEnabled: true,
      adminEligible: true,
      sessionId: 'sess-1',
    });
    const response = await apiHandler.fetch!(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'call_protected', arguments: { path: REAL_ADMIN_PATH } },
        }),
      }),
      envWithProtectedStore(created),
      ctx
    );
    expect(response.status).toBe(200);
    const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(json.result.content[0]!.text)).toMatchObject({
      status: 'otp_required',
      request_id: 'req-api',
    });
    expect(created[0]).toMatchObject({
      sessionId: 'sess-1',
      path: REAL_ADMIN_PATH,
      kind: 'debug',
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('runs an opted-in bundled admin path exactly once through submit_otp', async () => {
    const calls: string[] = [];
    const upstream = vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('user.getMe')) return Response.json({ result: { data: { isAdmin: true } } });
      return Response.json({ result: { data: { ok: true } } });
    });
    vi.stubGlobal('fetch', upstream);
    const created: Array<Record<string, unknown>> = [];
    const { ctx } = apiContext({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      kiloToken: 'kilo-1',
      clientId: 'client-1',
      adminEnabled: true,
      adminEligible: true,
      sessionId: 'sess-1',
    });
    const response = await apiHandler.fetch!(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'submit_otp', arguments: { request_id: 'req-api', otp: '123456' } },
        }),
      }),
      envWithProtectedStore(created, {
        outcome: { status: 'ok', path: REAL_ADMIN_PATH, inputJson: null },
      }),
      ctx
    );
    const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
    expect(json.result.content[0]!.text).toBe('{"ok":true}');
    expect(calls.filter(url => url.includes(`/api/trpc/${REAL_ADMIN_PATH}`))).toHaveLength(1);
  });

  it('search omits bundled admin rows for a grant without the opt-in and returns them when it opted in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({}))
    );
    const search = async (adminEnabled?: boolean): Promise<string> => {
      const { ctx } = apiContext({
        kiloUserId: 'user-1',
        organizationId: 'org-1',
        kiloToken: 'kilo-1',
        clientId: 'client-1',
        ...(adminEnabled ? { adminEnabled } : {}),
      });
      const response = await apiHandler.fetch!(
        new Request('https://kilo-mcp.test/mcp', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'search', arguments: { query: REAL_ADMIN_PATH } },
          }),
        }),
        { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
        ctx
      );
      return ((await response.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text;
    };
    expect(await search()).not.toContain(REAL_ADMIN_PATH);
    expect(await search(true)).toContain(REAL_ADMIN_PATH);
  });

  it('keeps the MCP CORS contract for a direct OPTIONS request', async () => {
    const { ctx } = apiContext({
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      kiloToken: 'kilo-token',
      clientId: 'client-1',
    });
    const response = await apiHandler.fetch!(
      new Request('https://kilo-mcp.test/mcp', { method: 'OPTIONS' }),
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      ctx
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });

  it('drops malformed inbound trace context and does not read the request body during apiHandler re-verification', async () => {
    const authority = {
      version: 1,
      ownerId: 'user-session',
      parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId: null,
      authorizationId: '22222222-2222-4222-8222-222222222222',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    };
    const cloudToken = `header.${btoa(JSON.stringify({ cloudAgentAuthority: authority }))}.fixture`;
    let captured: Headers | undefined;
    let bodyUsedDuringVerification: boolean | undefined;
    const request = new Request('https://kilo-mcp.test/mcp', {
      method: 'POST',
      headers: {
        ...JSON_HEADERS,
        traceparent: '00-not-valid',
        tracestate: 'vendor=value',
        baggage: 'tenant=abc',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (String(input).includes('/api/user')) {
          bodyUsedDuringVerification = request.bodyUsed;
          captured = new Headers(init?.headers);
          return Response.json({ id: authority.ownerId, cloudAgentAuthority: authority });
        }
        return new Response('unexpected', { status: 500 });
      })
    );
    const { ctx } = apiContext({
      kiloUserId: authority.ownerId,
      kiloToken: cloudToken,
      clientId: 'client-1',
      organizationId: null,
    });
    const response = await apiHandler.fetch!(
      request,
      { WEB_BASE_URL: 'https://app.kilo.ai' } as Env,
      ctx
    );
    expect(response.status).toBe(200);
    expect(captured?.get('traceparent')).toBeNull();
    expect(captured?.get('tracestate')).toBeNull();
    expect(captured?.get('baggage')).toBeNull();
    expect(bodyUsedDuringVerification).toBe(false);
  });

  it('rejects a grant with no Kilo token bound: 401 challenge + anonymous auth_failure', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const capture = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >;
      captured.push(...(body['batch'] as Array<Record<string, unknown>>));
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', capture);
    const { ctx, promises } = apiContext({
      kiloUserId: 'user-1',
      organizationId: null,
      clientId: 'c',
    });
    const response = await apiHandler.fetch!(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
      {
        WEB_BASE_URL: 'https://app.kilo.ai',
        NEXT_PUBLIC_POSTHOG_KEY: 'phc_test',
      } as unknown as Env,
      ctx
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('invalid_token');
    await Promise.all(promises);

    const rejected = captured.filter(payload => payload['event'] === 'kilo_mcp_call_rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!['distinct_id']).toBe(ANONYMOUS_DISTINCT_ID);
    const properties = rejected[0]!['properties'] as Record<string, unknown>;
    expect(properties).toMatchObject({ reason: 'auth_failure', $process_person_profile: false });
    expect(properties).not.toHaveProperty('userId');
  });
});

/**
 * s2 analytics wiring: the /mcp transport emits PostHog events through the
 * injected emitter. Captures are recorded through a fake fetch; the test awaits
 * the `waitUntil` promises before asserting.
 */
describe('analytics wiring (s2)', () => {
  type FakeCtx = { waitUntil(promise: Promise<unknown>): void };

  function createHarness(options?: {
    captureFetchImpl?: typeof fetch;
    upstreamFetchImpl?: typeof fetch;
  }) {
    const captured: Array<Record<string, unknown>> = [];
    const captureFetch = vi.fn((_url: string | URL, init?: RequestInit) => {
      const rawBody = init?.body;
      captured.push(
        JSON.parse(typeof rawBody === 'string' ? rawBody : '{}') as Record<string, unknown>
      );
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    const promises: Promise<unknown>[] = [];
    const ctx: FakeCtx = {
      waitUntil: promise => {
        promises.push(promise);
      },
    };
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: 'phc_test' },
      ctx,
      fetchImpl: options?.captureFetchImpl ?? (captureFetch as unknown as typeof fetch),
      log: console.log,
    });
    const handler = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
      analytics,
      ...(options?.upstreamFetchImpl ? { fetchImpl: options.upstreamFetchImpl } : {}),
    });
    return { captured, promises, handler };
  }

  async function post(
    handler: ReturnType<typeof createMcpHandler>,
    body: unknown,
    auth: ForwardedAuth = AUTH
  ): Promise<Response> {
    return handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      }),
      auth
    );
  }

  async function settle(promises: Promise<unknown>[]): Promise<void> {
    await Promise.all(promises);
  }

  function eventsNamed(
    captured: Array<Record<string, unknown>>,
    event: string
  ): Array<Record<string, unknown>> {
    return captured
      .flatMap(payload =>
        Array.isArray(payload['batch']) ? (payload['batch'] as Array<Record<string, unknown>>) : []
      )
      .filter(entry => entry['event'] === event);
  }

  function propertiesOf(payload: Record<string, unknown>): Record<string, unknown> {
    return payload['properties'] as Record<string, unknown>;
  }

  it('initialize emits kilo_mcp_session_started with the negotiated version and client name', async () => {
    const { captured, promises, handler } = createHarness();
    await post(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'claude-desktop' } },
    });
    await settle(promises);

    const events = eventsNamed(captured, 'kilo_mcp_session_started');
    expect(events).toHaveLength(1);
    expect(propertiesOf(events[0]!)).toMatchObject({
      feature: 'kilo-mcp',
      $lib: 'kilo-mcp-worker',
      protocolVersion: '2025-03-26',
      clientName: 'claude-desktop',
    });
  });

  it('search emits kilo_mcp_search_performed with hits, emptiness, and the query shape only', async () => {
    const { captured, promises, handler } = createHarness();
    await post(handler, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'organizations list' } },
    });
    await settle(promises);

    const events = eventsNamed(captured, 'kilo_mcp_search_performed');
    expect(events).toHaveLength(1);
    const properties = propertiesOf(events[0]!);
    expect(properties).toMatchObject({
      feature: 'kilo-mcp',
      $lib: 'kilo-mcp-worker',
      hitCount: 1,
      empty: false,
      queryTokenCount: 2,
      queryCharBucket: '17-64',
      limit: 10,
    });
    expect(JSON.stringify(properties)).not.toContain('organizations list');
    expect(eventsNamed(captured, 'kilo_mcp_tool_called')).toHaveLength(1);
  });

  it('an empty search emits empty: true and hitCount 0', async () => {
    const { captured, promises, handler } = createHarness();
    await post(handler, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'zzqqx nothing' } },
    });
    await settle(promises);

    const [event] = eventsNamed(captured, 'kilo_mcp_search_performed');
    const properties = propertiesOf(event!);
    expect(properties['empty']).toBe(true);
    expect(properties['hitCount']).toBe(0);
  });

  it('hashes the verified session id lazily and at most once per request', async () => {
    clearSessionHashCache();
    hashState.createHashCalls = 0;
    const { promises, handler } = createHarness();
    // Oversized ids bypass the module cache, so only the per-request memo keeps
    // this at one hash when a request emits multiple events.
    const uncachedSessionId = `lazy-session-id-${'x'.repeat(SESSION_HASH_MAX_CACHE_KEY_LENGTH)}`;
    const authWithSession: ForwardedAuth = { ...AUTH, sessionId: uncachedSessionId };

    await post(handler, { jsonrpc: '2.0', id: 40, method: 'tools/list' }, authWithSession);
    await settle(promises);
    expect(hashState.createHashCalls).toBe(0);

    await post(
      handler,
      {
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'organizations list' } },
      },
      authWithSession
    );
    await settle(promises);
    expect(hashState.createHashCalls).toBe(1);
  });

  it('a multi-event request sends one ordered batch and an event-free RPC sends none', async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(Response.json({ result: { data: { balance: 42 } } }))
    );
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    await post(handler, {
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'organizations list' } },
    });
    await settle(promises);
    expect(captured).toHaveLength(1);
    const searchBatch = captured[0]!['batch'] as Array<Record<string, unknown>>;
    expect(searchBatch.map(event => event['event'])).toEqual([
      'kilo_mcp_search_performed',
      'kilo_mcp_tool_called',
    ]);
    expect(searchBatch.every(event => typeof event['timestamp'] === 'string')).toBe(true);

    await post(handler, {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'nope.goes.here' } },
    });
    await settle(promises);
    expect(captured).toHaveLength(2);
    const rejectedBatch = captured[1]!['batch'] as Array<Record<string, unknown>>;
    expect(rejectedBatch.map(event => event['event'])).toEqual([
      'kilo_mcp_tool_called',
      'kilo_mcp_call_rejected',
    ]);

    await post(handler, { jsonrpc: '2.0', id: 43, method: 'tools/list' });
    await settle(promises);
    expect(captured).toHaveLength(2);
  });

  it('keeps concurrent requests on a reused handler isolated into one batch each', async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(Response.json({ result: { data: { balance: 42 } } }))
    );
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    const authA: ForwardedAuth = { ...AUTH, kiloUserId: 'user-a', sessionId: 'session-a' };
    const authB: ForwardedAuth = { ...AUTH, kiloUserId: 'user-b', sessionId: 'session-b' };
    await Promise.all([
      post(
        handler,
        {
          jsonrpc: '2.0',
          id: 44,
          method: 'tools/call',
          params: { name: 'search', arguments: { query: 'organizations list' } },
        },
        authA
      ),
      post(
        handler,
        {
          jsonrpc: '2.0',
          id: 45,
          method: 'tools/call',
          params: { name: 'call', arguments: { path: 'nope.goes.here' } },
        },
        authB
      ),
    ]);
    await settle(promises);

    expect(captured).toHaveLength(2);
    const batches = captured.map(payload => payload['batch'] as Array<Record<string, unknown>>);
    const byUser = (userId: string) =>
      batches.filter(batch =>
        batch.every(event => (event['properties'] as Record<string, unknown>)['userId'] === userId)
      );
    const aBatches = byUser('user-a');
    const bBatches = byUser('user-b');
    expect(aBatches).toHaveLength(1);
    expect(bBatches).toHaveLength(1);
    expect(aBatches[0]!.map(event => event['event'])).toEqual([
      'kilo_mcp_search_performed',
      'kilo_mcp_tool_called',
    ]);
    expect(bBatches[0]!.map(event => event['event'])).toEqual([
      'kilo_mcp_tool_called',
      'kilo_mcp_call_rejected',
    ]);
  });

  it('a successful call emits exactly one kilo_mcp_tool_called with the resolved path and latency', async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(Response.json({ result: { data: { balance: 42 } } }))
    );
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    const response = await post(handler, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'organizations.list' } },
    });
    expect(response.status).toBe(200);
    await settle(promises);

    const events = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(events).toHaveLength(1);
    const properties = propertiesOf(events[0]!);
    expect(properties).toMatchObject({
      feature: 'kilo-mcp',
      $lib: 'kilo-mcp-worker',
      tool: 'call',
      path: 'organizations.list',
      success: true,
    });
    expect(typeof properties['latencyMs']).toBe('number');
    expect(properties['latencyMs'] as number).toBeGreaterThanOrEqual(0);
    expect(eventsNamed(captured, 'kilo_mcp_call_rejected')).toHaveLength(0);
  });

  it('an unknown path emits unknown_path on tool_called and call_rejected, and never forwards', async () => {
    const upstream = vi.fn();
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    await post(handler, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'nope.goes.here' } },
    });
    await settle(promises);

    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(toolEvents).toHaveLength(1);
    expect(propertiesOf(toolEvents[0]!)).toMatchObject({
      tool: 'call',
      success: false,
      errorClass: 'unknown_path',
    });
    // The attempted path is not a catalog key, so it is never recorded.
    expect(propertiesOf(toolEvents[0]!)).not.toHaveProperty('path');

    const rejected = eventsNamed(captured, 'kilo_mcp_call_rejected');
    expect(rejected).toHaveLength(1);
    expect(propertiesOf(rejected[0]!)).toMatchObject({ reason: 'unknown_path' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('schema-invalid input emits schema_invalid with the catalog path on tool_called and call_rejected', async () => {
    const upstream = vi.fn();
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    await post(handler, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'cliSessions.search', input: { query: 12 } } },
    });
    await settle(promises);

    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(toolEvents).toHaveLength(1);
    expect(propertiesOf(toolEvents[0]!)).toMatchObject({
      tool: 'call',
      path: 'cliSessions.search',
      success: false,
      errorClass: 'schema_invalid',
    });

    const rejected = eventsNamed(captured, 'kilo_mcp_call_rejected');
    expect(rejected).toHaveLength(1);
    expect(propertiesOf(rejected[0]!)).toMatchObject({
      reason: 'schema_invalid',
      path: 'cliSessions.search',
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('an unknown tool emits unknown_tool and never records the caller-supplied name', async () => {
    // `tools/call` accepts any string as `name`; a caller must not be able to
    // put arbitrary text into PostHog through it.
    const callerName = 'delete-me@example.com <script>alert(1)</script>';
    const { captured, promises, handler } = createHarness();
    await post(handler, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: callerName, arguments: {} },
    });
    await settle(promises);

    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(toolEvents).toHaveLength(1);
    expect(propertiesOf(toolEvents[0]!)).toMatchObject({
      tool: 'unknown',
      success: false,
      errorClass: 'unknown_tool',
    });
    expect(JSON.stringify(toolEvents[0])).not.toContain(callerName);
    expect(propertiesOf(toolEvents[0]!)).not.toHaveProperty('path');
    expect(eventsNamed(captured, 'kilo_mcp_call_rejected')).toHaveLength(0);
  });

  it('an upstream network failure emits upstream_unreachable and is not a rejected call', async () => {
    const upstream = vi.fn(() => Promise.reject(new Error('network down')));
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    await post(handler, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'organizations.list' } },
    });
    await settle(promises);

    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(toolEvents).toHaveLength(1);
    expect(propertiesOf(toolEvents[0]!)).toMatchObject({
      tool: 'call',
      path: 'organizations.list',
      success: false,
      errorClass: 'upstream_unreachable',
    });
    expect(eventsNamed(captured, 'kilo_mcp_call_rejected')).toHaveLength(0);
  });

  it('an ambiguous mutation transport failure emits upstream_unreachable_ambiguous', async () => {
    const upstream = vi.fn(() => Promise.reject(new Error('network down')));
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    await post(handler, {
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'teams.create', input: { name: 'core' } } },
    });
    await settle(promises);

    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(toolEvents).toHaveLength(1);
    expect(propertiesOf(toolEvents[0]!)).toMatchObject({
      tool: 'call',
      path: 'teams.create',
      success: false,
      errorClass: 'upstream_unreachable_ambiguous',
    });
    expect(eventsNamed(captured, 'kilo_mcp_call_rejected')).toHaveLength(0);
  });

  it('a mutation app-level 5xx error emits upstream_unreachable_ambiguous, not upstream_error', async () => {
    // The app answered, but a 5xx-class tRPC error can follow a committed
    // write: the class must say the outcome is unknown, not that the request
    // failed cleanly.
    const upstream = vi.fn(() =>
      Promise.resolve(
        Response.json(
          {
            error: {
              message: 'Output validation failed',
              code: -32603,
              data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: 'teams.create' },
            },
          },
          { status: 500 }
        )
      )
    );
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    await post(handler, {
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'teams.create', input: { name: 'core' } } },
    });
    await settle(promises);

    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(toolEvents).toHaveLength(1);
    expect(propertiesOf(toolEvents[0]!)).toMatchObject({
      tool: 'call',
      path: 'teams.create',
      success: false,
      errorClass: 'upstream_unreachable_ambiguous',
    });
    expect(eventsNamed(captured, 'kilo_mcp_call_rejected')).toHaveLength(0);
  });

  it('every captured payload carries no bearer or PostHog key inside its properties', async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(Response.json({ result: { data: { ok: true } } }))
    );
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    for (const body of [
      { jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'organizations list' } },
      },
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'nope.goes.here' } },
      },
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'cliSessions.search', input: { query: 12 } } },
      },
    ]) {
      await post(handler, body);
    }
    await settle(promises);

    expect(captured.length).toBeGreaterThan(0);
    for (const payload of captured) {
      expect(payload['api_key']).toBe('phc_test');
      const events = payload['batch'] as Array<Record<string, unknown>>;
      expect(events.length).toBeGreaterThan(0);
      expect(JSON.stringify(payload)).not.toContain('kilo-token');
      for (const event of events) {
        const properties = propertiesOf(event);
        expect(JSON.stringify(properties)).not.toContain('phc_');
        for (const value of Object.values(properties)) {
          if (typeof value === 'string') {
            expect(value).not.toContain('organizations list');
          }
        }
      }
    }
  });

  it('a rejecting capture transport leaves the JSON-RPC response unchanged and raises no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const rejecting = vi.fn(() => Promise.reject(new Error('capture down')));
      const { promises, handler } = createHarness({
        captureFetchImpl: rejecting as unknown as typeof fetch,
      });
      const response = await post(handler, {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'search', arguments: { query: 'organizations list' } },
      });
      expect(response.status).toBe(200);
      const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
      expect(json.result.content[0]!.text).toContain('organizations.list');

      await settle(promises);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('an authenticated request binds the event to the grant user and organization', async () => {
    const upstream = vi.fn(() =>
      Promise.resolve(Response.json({ result: { data: { balance: 42 } } }))
    );
    const { captured, promises, handler } = createHarness({
      upstreamFetchImpl: upstream as unknown as typeof fetch,
    });
    const response = await post(
      handler,
      {
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      {
        authorization: 'Bearer kilo-token',
        organizationId: 'org-1',
        kiloUserId: 'user-1',
        clientId: 'client-1',
      }
    );
    expect(response.status).toBe(200);
    await settle(promises);

    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');
    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0]!['distinct_id']).toBe('user-1');
    expect(propertiesOf(toolEvents[0]!)).toMatchObject({
      userId: 'user-1',
      organizationId: 'org-1',
    });
    expect(propertiesOf(toolEvents[0]!)).not.toHaveProperty('$process_person_profile');
  });

  it('emits topPaths, usedSemantic, schemaLocations, and a consistent hashed sessionHash', async () => {
    const rawSessionId = 'secret-mcp-session-abc-123';
    const captureFetch = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })));
    const captured: Array<Record<string, unknown>> = [];
    const trackingFetch = vi.fn((_input: string | URL, init?: RequestInit) => {
      captured.push(
        JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      );
      return captureFetch();
    });
    const promises: Promise<unknown>[] = [];
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: 'phc_test' },
      ctx: {
        waitUntil: promise => {
          promises.push(promise);
        },
      },
      fetchImpl: trackingFetch as unknown as typeof fetch,
      log: () => {},
    });
    const handler = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
      semanticCandidates: async () => [{ path: 'organizations.list', score: 0.9 }],
      analytics,
    });
    const authWithSession: ForwardedAuth = { ...AUTH, sessionId: rawSessionId };
    const postWithSession = (body: unknown) =>
      handler(
        new Request('https://kilo-mcp.test/mcp', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(body),
        }),
        authWithSession
      );

    await postWithSession({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test-client' } },
    });
    await postWithSession({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'organizations list' } },
    });
    await postWithSession({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'call', arguments: { path: 'cliSessions.search', input: { query: 12 } } },
    });
    await settle(promises);

    const sessionEvents = eventsNamed(captured, 'kilo_mcp_session_started');
    const searchEvents = eventsNamed(captured, 'kilo_mcp_search_performed');
    const rejectedEvents = eventsNamed(captured, 'kilo_mcp_call_rejected');
    const toolEvents = eventsNamed(captured, 'kilo_mcp_tool_called');

    const sessionHash = propertiesOf(sessionEvents[0]!)['sessionHash'] as string;
    expect(sessionHash).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(captured)).not.toContain(rawSessionId);

    expect(propertiesOf(searchEvents[0]!)).toMatchObject({
      topPaths: ['organizations.list'],
      usedSemantic: true,
      sessionHash,
    });
    expect(propertiesOf(rejectedEvents[0]!)).toMatchObject({
      reason: 'schema_invalid',
      path: 'cliSessions.search',
      schemaLocations: ['#/properties/query/type'],
      sessionHash,
    });
    const failedCall = toolEvents.find(event => propertiesOf(event)['tool'] === 'call')!;
    expect(propertiesOf(failedCall)).toMatchObject({
      schemaLocations: ['#/properties/query/type'],
      sessionHash,
    });
  });

  it('hashes only verified grant sessionId (legacy and UTS utsSessionId) and ignores Mcp-Session-Id headers', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const promises: Promise<unknown>[] = [];
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: 'phc_test' },
      ctx: {
        waitUntil: promise => {
          promises.push(promise);
        },
      },
      fetchImpl: (async (_input: string | URL, init?: RequestInit) => {
        captured.push(
          JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
        );
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
      log: () => {},
    });
    const handler = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
      analytics,
    });

    // Legacy grant with sessionId: headerless initialize and header-bearing search share the same hash.
    await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      AUTH_ADMIN
    );
    await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'Mcp-Session-Id': 'caller-spoofed-header' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'search', arguments: { query: 'organizations' } },
        }),
      }),
      AUTH_ADMIN
    );

    // UTS grant with utsSessionId emits a stable hash without any Mcp-Session-Id header.
    const utsAuth: ForwardedAuth = {
      credential: 'uts',
      utsSessionId: 'uts-sid-987',
      kiloUserId: 'user-1',
      clientId: 'client-1',
      catalogScope: 'kilo-mcp:catalog.invoke',
      kiloApiAuthorization: async () => 'Bearer delegated',
    };
    await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize', params: {} }),
      }),
      utsAuth
    );

    // A grant without a verified session ID omits sessionHash even when the
    // caller supplies an `Mcp-Session-Id` header.
    await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'Mcp-Session-Id': 'unverified-header-session' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'initialize', params: {} }),
      }),
      AUTH
    );
    await settle(promises);

    const sessionEvents = eventsNamed(captured, 'kilo_mcp_session_started');
    const searchEvents = eventsNamed(captured, 'kilo_mcp_search_performed');
    const legacyHash = propertiesOf(sessionEvents[0]!)['sessionHash'] as string;
    const utsHash = propertiesOf(sessionEvents[1]!)['sessionHash'] as string;

    expect(legacyHash).toMatch(/^[0-9a-f]{16}$/);
    expect(propertiesOf(searchEvents[0]!)['sessionHash']).toBe(legacyHash);
    expect(utsHash).toMatch(/^[0-9a-f]{16}$/);
    expect(utsHash).not.toBe(legacyHash);
    expect(propertiesOf(sessionEvents[2]!)).not.toHaveProperty('sessionHash');
    expect(JSON.stringify(captured)).not.toContain('session-1');
    expect(JSON.stringify(captured)).not.toContain('uts-sid-987');
    expect(JSON.stringify(captured)).not.toContain('caller-spoofed-header');
    expect(JSON.stringify(captured)).not.toContain('unverified-header-session');
  });
});

describe('send_feedback tool and feedback pointer gating', () => {
  const catalogWithFeedback: Catalog = {
    ...testCatalog,
    'feedback.submit': {
      path: 'feedback.submit',
      kind: 'mutation',
      summary: 'Submit feedback about Kilo.',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          feedback_text: { type: 'string' },
          feedback_for: { type: 'string', minLength: 1 },
          source: { type: 'string', minLength: 1 },
          context_json: { type: 'object', additionalProperties: {} },
        },
      },
      tags: ['feedback'],
      searchBlob: 'feedback.submit Submit feedback about Kilo.',
    },
  };

  it('exposes send_feedback in tools/list and instructions only when feedback.submit is in catalog', async () => {
    const withFeedback = createMcpHandler({
      catalog: catalogWithFeedback,
      webBaseUrl: 'https://app.kilo.ai',
    });
    const withoutFeedback = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
    });

    expect(canUseSendFeedback(AUTH, catalogWithFeedback)).toBe(true);
    expect(canUseSendFeedback(AUTH, testCatalog)).toBe(false);

    const listWith = (await (
      await rpc(withFeedback, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    ).json()) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema?: {
            properties?: Record<string, { maxLength?: number }>;
          };
        }>;
      };
    };
    expect(listWith.result.tools.map(t => t.name)).toEqual(['search', 'call', 'send_feedback']);
    const feedbackTool = listWith.result.tools.find(tool => tool.name === 'send_feedback');
    expect(feedbackTool?.inputSchema?.properties?.feedback_text?.maxLength).toBe(
      MAX_FEEDBACK_TEXT_LENGTH
    );
    expect(feedbackTool?.inputSchema?.properties?.tool?.maxLength).toBe(MAX_FEEDBACK_TOOL_LENGTH);
    expect(feedbackTool?.inputSchema?.properties?.path?.maxLength).toBe(MAX_FEEDBACK_PATH_LENGTH);

    const listAdminWith = (await (
      await rpc(withFeedback, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, AUTH_ADMIN)
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(listAdminWith.result.tools.map(t => t.name)).toEqual([
      'search',
      'call',
      'send_feedback',
      'call_protected',
      'submit_otp',
    ]);

    const initWith = (await (
      await rpc(withFeedback, { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} })
    ).json()) as { result: { instructions: string } };
    expect(initWith.result.instructions).toContain('send_feedback');
    expect(initWith.result.instructions).not.toContain('https://app.kilo.ai/feedback');

    const initWithout = (await (
      await rpc(withoutFeedback, { jsonrpc: '2.0', id: 4, method: 'initialize', params: {} })
    ).json()) as { result: { instructions: string } };
    expect(initWithout.result.instructions).not.toContain('send_feedback');
    expect(initWithout.result.instructions).not.toContain('https://app.kilo.ai/feedback');
  });

  it('forwards send_feedback to feedback.submit with source/feedback_for mcp and never leaks feedback_text to telemetry', async () => {
    const upstream = vi.fn(async (_input: string | URL, _init?: RequestInit) =>
      Response.json({ result: { data: { id: 'fb-1' } } })
    );
    const captured: Array<Record<string, unknown>> = [];
    const promises: Promise<unknown>[] = [];
    const analytics = createMcpAnalytics({
      env: { NEXT_PUBLIC_POSTHOG_KEY: 'phc_test' },
      ctx: {
        waitUntil: promise => {
          promises.push(promise);
        },
      },
      fetchImpl: (async (_input: string | URL, init?: RequestInit) => {
        captured.push(
          JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
        );
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
      log: () => {},
    });
    const handler = createMcpHandler({
      catalog: catalogWithFeedback,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl: upstream as unknown as typeof fetch,
      analytics,
    });

    const secretReport = 'PRIVATE-REPORT-TEXT-xyz';
    const response = await rpc(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'send_feedback',
        arguments: {
          feedback_text: secretReport,
          category: 'schema_issue',
          tool: 'call',
          path: 'organizations.list',
          extraIgnored: 'must-not-be-forwarded',
        },
      },
    });
    await Promise.all(promises);

    expect(response.status).toBe(200);
    const json = (await response.json()) as { result: { content: Array<{ text: string }> } };
    expect(json.result.content[0]!.text).toBe('{"id":"fb-1"}');

    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe('https://app.kilo.ai/api/trpc/feedback.submit');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(typeof init?.body === 'string' ? init.body : '{}')).toEqual({
      feedback_text: secretReport,
      feedback_for: 'mcp',
      source: 'mcp',
      context_json: {
        serverVersion: '1.0.0',
        category: 'schema_issue',
        tool: 'call',
        path: 'organizations.list',
      },
    });

    expect(captured).toHaveLength(1);
    const feedbackBatch = captured[0]!['batch'] as Array<Record<string, unknown>>;
    expect(feedbackBatch).toHaveLength(1);
    expect(feedbackBatch[0]!['properties']).toMatchObject({
      tool: 'send_feedback',
      path: 'organizations.list',
      success: true,
    });
    expect(JSON.stringify(captured)).not.toContain(secretReport);
  });

  it('points failed calls to send_feedback when available, omits pointer on send_feedback failures or when unavailable', async () => {
    const withFeedback = createMcpHandler({
      catalog: catalogWithFeedback,
      webBaseUrl: 'https://app.kilo.ai',
    });
    const withoutFeedback = createMcpHandler({
      catalog: testCatalog,
      webBaseUrl: 'https://app.kilo.ai',
    });

    const badCall = toolErrorOf(
      (await (
        await rpc(withFeedback, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'call', arguments: { path: 'nope.missing' } },
        })
      ).json()) as Record<string, unknown>
    );
    expect(badCall.data['feedback']).toContain('send_feedback');
    expect(badCall.message).toContain('send_feedback');
    expect(String(badCall.data['feedback'])).not.toContain('https://app.kilo.ai/feedback');

    const badFeedback = toolErrorOf(
      (await (
        await rpc(withFeedback, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'send_feedback', arguments: { feedback_text: '   ' } },
        })
      ).json()) as Record<string, unknown>
    );
    expect(badFeedback.code).toBe(-32602);
    expect(badFeedback.data['feedback']).toBeUndefined();

    const badCallNoFeedback = toolErrorOf(
      (await (
        await rpc(withoutFeedback, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'call', arguments: { path: 'nope.missing' } },
        })
      ).json()) as Record<string, unknown>
    );
    expect(badCallNoFeedback.data['feedback']).toBeUndefined();

    const hiddenCall = (await (
      await rpc(withoutFeedback, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'send_feedback', arguments: { feedback_text: 'hello' } },
      })
    ).json()) as { error: { code: number; message: string } };
    expect(hiddenCall.error.code).toBe(-32602);
    expect(hiddenCall.error.message).toBe(
      'Unknown tool "send_feedback". Available tools: search, call.'
    );
  });
});

describe('MCP 2025-11-25 conformance, metadata, scope step-up, and trace propagation', () => {
  it('defaults initialize to 2025-11-25, negotiates supported versions, and includes SEP-973 serverInfo metadata', async () => {
    const defaulted = await rpcResult({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { capabilities: {} },
    });
    const res = defaulted.json['result'] as Record<string, unknown>;
    expect(res['protocolVersion']).toBe('2025-11-25');
    expect(res['serverInfo']).toMatchObject({
      name: 'kilo-mcp',
      title: 'Kilo MCP',
      version: '1.0.0',
      websiteUrl: 'https://kilo.ai',
    });
    expect(typeof (res['serverInfo'] as Record<string, unknown>)['description']).toBe('string');
    expect(
      ((res['serverInfo'] as Record<string, unknown>)['icons'] as Array<{ mimeType: string }>).map(
        icon => icon.mimeType
      )
    ).toEqual(['image/png', 'image/svg+xml']);

    const unknownVersion = await rpcResult({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01', capabilities: {} },
    });
    expect((unknownVersion.json['result'] as Record<string, unknown>)['protocolVersion']).toBe(
      '2025-11-25'
    );
  });

  it('rejects non-JSON Content-Type with 415 and unsupported MCP-Protocol-Version header with 400', async () => {
    const handler = makeHandler();
    const textRes = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
      AUTH
    );
    expect(textRes.status).toBe(415);

    const noTypeRes = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
      AUTH
    );
    expect(noTypeRes.status).toBe(415);

    const badVersion = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'ping' }, AUTH, {
      'MCP-Protocol-Version': '2024-01-01',
    });
    expect(badVersion.status).toBe(400);

    const okVersion = await rpc(handler, { jsonrpc: '2.0', id: 1, method: 'ping' }, AUTH, {
      'MCP-Protocol-Version': '2025-11-25',
    });
    expect(okVersion.status).toBe(200);

    const preflight = await handler(
      new Request('https://kilo-mcp.test/mcp', { method: 'OPTIONS' }),
      AUTH
    );
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('MCP-Protocol-Version');
  });

  it('publishes accurate tool annotations, titles, and search outputSchema', async () => {
    const response = await rpc(
      makeHandler(),
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      AUTH_ADMIN
    );
    const tools = (
      (await response.json()) as {
        result: {
          tools: Array<{
            name: string;
            title?: string;
            outputSchema?: Record<string, unknown>;
            annotations?: Record<string, unknown>;
          }>;
        };
      }
    ).result.tools;
    const byName = new Map(tools.map(t => [t.name, t]));
    expect(byName.get('search')?.title).toBe('Search Kilo API Catalog');
    expect(byName.get('search')?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get('search')?.outputSchema).toMatchObject({
      type: 'object',
      required: ['results'],
    });
    expect(byName.get('call')?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(byName.get('call_protected')?.annotations?.['readOnlyHint']).toBe(false);
    expect(byName.get('submit_otp')?.annotations?.['destructiveHint']).toBe(true);
  });

  it('returns structuredContent matching text payload for search results', async () => {
    const { json } = await rpcResult({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'organizations list' } },
    });
    const result = json['result'] as {
      content: Array<{ text: string }>;
      structuredContent: { results: Array<{ path: string }> };
    };
    expect(result.structuredContent).toEqual(JSON.parse(result.content[0]!.text));
    expect(result.structuredContent.results[0]?.path).toBe('organizations.list');
  });

  it('emits HTTP 403 WWW-Authenticate insufficient_scope when UTS step-up resolver names a required scope', async () => {
    const handler = createMcpHandler({
      catalog: {},
      webBaseUrl: 'https://app.kilo.ai',
      resolveStepUpScope: path =>
        path === 'organizations.list' ? 'kilo-mcp:catalog.invoke' : null,
    });
    const utsAuth: ForwardedAuth = {
      credential: 'uts',
      kiloUserId: 'user-1',
      clientId: 'https://client.example/meta.json',
      catalogScope: 'kilo-mcp:catalog.read',
      kiloApiAuthorization: async () => 'Bearer delegated',
    };
    const stepUpRes = await rpc(
      handler,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'organizations.list' } },
      },
      utsAuth
    );
    expect(stepUpRes.status).toBe(403);
    const challenge = stepUpRes.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="kilo-mcp:catalog.invoke"');
    expect(challenge).toContain(
      'resource_metadata="https://kilo-mcp.test/.well-known/oauth-protected-resource/mcp"'
    );

    const unknownRes = await rpc(
      handler,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'call', arguments: { path: 'admin.getMetrics' } },
      },
      utsAuth
    );
    expect(unknownRes.status).toBe(200);
    expect(toolErrorOf((await unknownRes.json()) as Record<string, unknown>).code).toBe(-32602);

    // Real resolver: narrow org-pending scope wins over broad catalog.invoke when enabled,
    // decodes stringified JSON inputs identically to enforcement, and refuses guarded/cross-org/unknown paths.
    const orgId = '26ef646a-13d5-4ca7-95e8-4a52a4d47e50';
    const otherOrgId = '9d732542-d82f-4fa7-9c11-fd89239fd677';
    const orgReadAuth: ForwardedAuth = { ...utsAuth, organizationId: orgId };
    expect(
      resolveUtsStepUpScope(
        'organizations.cloudAgentNext.getPendingInteractions',
        { organizationId: orgId, cloudAgentSessionId: 'ses-1' },
        orgReadAuth
      )
    ).toBe('kilo-mcp:cloud-agent.pending-interactions.read');
    expect(
      resolveUtsStepUpScope(
        'organizations.cloudAgentNext.getPendingInteractions',
        JSON.stringify({ organizationId: orgId, cloudAgentSessionId: 'ses-1' }),
        orgReadAuth
      )
    ).toBe('kilo-mcp:cloud-agent.pending-interactions.read');
    expect(
      resolveUtsStepUpScope(
        'organizations.cloudAgentNext.getPendingInteractions',
        { organizationId: otherOrgId, cloudAgentSessionId: 'ses-1' },
        orgReadAuth
      )
    ).toBeNull();
    // Personal read caller passing stringified JSON naming an org gets null (matches enforcement).
    expect(
      resolveUtsStepUpScope(
        'organizations.cloudAgentNext.getPendingInteractions',
        JSON.stringify({ organizationId: orgId, cloudAgentSessionId: 'ses-1' }),
        utsAuth
      )
    ).toBeNull();
    for (const path of ['models.list', 'models.preferred', 'models.providerNames']) {
      expect(resolveUtsStepUpScope(path, undefined, orgReadAuth)).toBe('kilo-mcp:catalog.invoke');
    }
    expect(resolveUtsStepUpScope('admin.users.list', undefined, orgReadAuth)).toBeNull();
    expect(resolveUtsStepUpScope('does.not.exist', undefined, orgReadAuth)).toBeNull();
  });

  it('forwards valid SEP-414 traceparent/tracestate from params._meta upstream and ignores invalid ones', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: { data: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'kilo=1';
    await rpcResult(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'call',
          arguments: { path: 'organizations.list' },
          _meta: { traceparent, tracestate },
        },
      },
      fetchImpl
    );
    const [, init1] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init1.headers as Record<string, string>)['traceparent']).toBe(traceparent);
    expect((init1.headers as Record<string, string>)['tracestate']).toBe(tracestate);

    await rpcResult(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'call',
          arguments: { path: 'organizations.list' },
          _meta: { traceparent: 'invalid-header' },
        },
      },
      fetchImpl
    );
    const [, init2] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect((init2.headers as Record<string, string>)['traceparent']).toBeUndefined();
  });
});

it('derives provider endpoints and resource metadata URLs from the shared path constants', async () => {
  vi.resetModules();
  vi.doMock('./auth/http', async importOriginal => {
    const actual = await importOriginal<typeof AuthHttpModule>();
    return {
      ...actual,
      AUTH_PATHS: {
        ...actual.AUTH_PATHS,
        authorize: '/drift-authorize',
        register: '/drift-register',
        protectedResource: '/drift-protected-resource',
      },
    };
  });
  vi.doMock('./oauth/refresh-reuse', async importOriginal => {
    const actual = await importOriginal<typeof RefreshReuseModule>();
    return { ...actual, TOKEN_ENDPOINT_PATH: '/drift-token' };
  });
  try {
    const [{ providerOptions: drifted }, { resourceMetadataUrlOf }] = await Promise.all([
      import('./index'),
      import('./uts/reader'),
    ]);
    expect(drifted.authorizeEndpoint).toBe('/drift-authorize');
    expect(drifted.tokenEndpoint).toBe('/drift-token');
    expect(drifted.clientRegistrationEndpoint).toBe('/drift-register');
    expect(resourceMetadataUrlOf('https://kilo-mcp.test/mcp')).toBe(
      'https://kilo-mcp.test/drift-protected-resource/mcp'
    );
  } finally {
    vi.doUnmock('./auth/http');
    vi.doUnmock('./oauth/refresh-reuse');
    vi.resetModules();
  }
});
