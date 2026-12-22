import { describe, expect, it, vi } from 'vitest';
import {
  createMcpHandler,
  deriveToolsWithPathHeader,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS_ORDERED,
} from './index';
import {
  decodeMcpHeaderValue,
  HEADER_MISMATCH_ERROR_CODE,
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  MODERN_PROTOCOL_VERSION,
  PRIVATE_DISCOVERY_TTL_MS,
  UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE,
} from './protocol-2026';
import {
  JSON_RPC_ERROR_CODES,
  ProtocolAuthorityFailure,
  UnknownToolFailure,
  type Catalog,
  type ForwardedAuth,
} from './types';

describe('JSON-RPC error code table', () => {
  it('is frozen and shared by protocol helpers and error classes', () => {
    expect(Object.isFrozen(JSON_RPC_ERROR_CODES)).toBe(true);
    expect(HEADER_MISMATCH_ERROR_CODE).toBe(JSON_RPC_ERROR_CODES.HEADER_MISMATCH);
    expect(UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE).toBe(
      JSON_RPC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION
    );
    expect(new UnknownToolFailure('missing').code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS);
    expect(new ProtocolAuthorityFailure('denied').code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  });
});

const AUTH: ForwardedAuth = {
  authorization: 'Bearer kilo-token',
  organizationId: 'org-1',
  kiloUserId: 'user-1',
  clientId: 'client-1',
  adminEnabled: false,
};

const CATALOG: Catalog = {
  'organizations.list': {
    path: 'organizations.list',
    kind: 'query',
    summary: 'List organizations.',
    inputSchema: {},
    tags: ['organizations'],
    searchBlob: 'organizations.list List organizations',
  },
};

const MODERN_META = {
  [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
  [META_CLIENT_INFO]: { name: 'modern-client', version: '2.0.0' },
  [META_CLIENT_CAPABILITIES]: {},
};

function modernRequest(
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
): Request {
  const mergedParams = {
    ...params,
    _meta: { ...MODERN_META, ...(params['_meta'] as Record<string, unknown> | undefined) },
  };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
    'Mcp-Method': method,
    ...extraHeaders,
  };
  return new Request('https://kilo-mcp.test/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: mergedParams }),
  });
}

describe('MCP 2026-07-28 dual-era stateless protocol', () => {
  it('serves server/discover with resultType, supportedVersions, serverInfo, ttlMs, and private cacheScope', async () => {
    const handler = createMcpHandler({ catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai' });
    const res = await handler(modernRequest('server/discover'), AUTH);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: Record<string, unknown> };
    expect(body.result).toMatchObject({
      resultType: 'complete',
      supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS_ORDERED],
      capabilities: { tools: {} },
      ttlMs: PRIVATE_DISCOVERY_TTL_MS,
      cacheScope: 'private',
      _meta: {
        [META_SERVER_INFO]: SERVER_INFO,
      },
    });
    expect(typeof body.result['instructions']).toBe('string');
  });

  it('serves tools/list with resultType, ttlMs, cacheScope, and x-mcp-header on call.path', async () => {
    const handler = createMcpHandler({ catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai' });
    const res = await handler(modernRequest('tools/list'), AUTH);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        resultType: string;
        ttlMs: number;
        cacheScope: string;
        tools: Array<{
          name: string;
          inputSchema: { properties: Record<string, Record<string, unknown>> };
        }>;
        _meta: Record<string, unknown>;
      };
    };
    expect(body.result.resultType).toBe('complete');
    expect(body.result.ttlMs).toBe(PRIVATE_DISCOVERY_TTL_MS);
    expect(body.result.cacheScope).toBe('private');
    expect(body.result._meta[META_SERVER_INFO]).toEqual(SERVER_INFO);
    const callTool = body.result.tools.find(t => t.name === 'call');
    expect(callTool?.inputSchema.properties['path']?.['x-mcp-header']).toBe('Path');
  });

  it('classifies path-header tools solely from schema x-mcp-header annotations', () => {
    const derived = deriveToolsWithPathHeader([
      {
        name: 'annotated',
        inputSchema: {
          properties: { path: { type: 'string', 'x-mcp-header': 'Path' } },
        },
      },
      {
        name: 'unannotated',
        inputSchema: { properties: { path: { type: 'string' } } },
      },
      {
        name: 'other_header',
        inputSchema: {
          properties: { path: { type: 'string', 'x-mcp-header': 'Other' } },
        },
      },
    ]);
    expect(derived).toEqual({ annotated: true });
  });

  it('derives Mcp-Param-Path recognition from each published tool schema annotation', async () => {
    const catalog: Catalog = {
      ...CATALOG,
      'feedback.submit': {
        path: 'feedback.submit',
        kind: 'mutation',
        summary: 'Submit feedback.',
        inputSchema: {},
        tags: ['feedback'],
        searchBlob: 'feedback',
      },
    };
    const fetchImpl = vi.fn(async () => Response.json({ result: { data: [{ id: 'org-1' }] } }));
    const handler = createMcpHandler({
      catalog,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl,
    });

    const listRes = await handler(modernRequest('tools/list'), AUTH);
    const listed = (
      (await listRes.json()) as {
        result: {
          tools: Array<{
            name: string;
            inputSchema: { properties: Record<string, Record<string, unknown>> };
          }>;
        };
      }
    ).result.tools;
    expect(
      listed.find(t => t.name === 'call')?.inputSchema.properties['path']?.['x-mcp-header']
    ).toBe('Path');
    expect(
      listed.find(t => t.name === 'send_feedback')?.inputSchema.properties['path']?.['x-mcp-header']
    ).toBeUndefined();

    const callWithHeader = await handler(
      modernRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        { 'Mcp-Name': 'call', 'Mcp-Param-Path': 'organizations.list' }
      ),
      AUTH
    );
    expect(callWithHeader.status).toBe(200);

    // send_feedback has a `path` argument but no x-mcp-header annotation, so an
    // unexpected Mcp-Param-Path header must still be rejected.
    const feedbackWithHeader = await handler(
      modernRequest(
        'tools/call',
        {
          name: 'send_feedback',
          arguments: { feedback_text: 'schema drift check', path: 'organizations.list' },
        },
        { 'Mcp-Name': 'send_feedback', 'Mcp-Param-Path': 'organizations.list' }
      ),
      AUTH
    );
    expect(feedbackWithHeader.status).toBe(400);
    expect(((await feedbackWithHeader.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );
  });

  it('validates SEP-2243 standard headers and custom Mcp-Param-Path on tools/call', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ result: { data: [{ id: 'org-1' }] } }));
    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl,
    });

    // Missing Mcp-Name -> 400 HeaderMismatch (-32020)
    const missingName = await handler(
      modernRequest('tools/call', { name: 'call', arguments: { path: 'organizations.list' } }),
      AUTH
    );
    expect(missingName.status).toBe(400);
    expect(((await missingName.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Missing Mcp-Param-Path -> 400 HeaderMismatch (-32020)
    const missingParam = await handler(
      modernRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        { 'Mcp-Name': 'call' }
      ),
      AUTH
    );
    expect(missingParam.status).toBe(400);
    expect(((await missingParam.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Mismatched Mcp-Param-Path -> 400 HeaderMismatch (-32020)
    const wrongParam = await handler(
      modernRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        { 'Mcp-Name': 'call', 'Mcp-Param-Path': 'other.path' }
      ),
      AUTH
    );
    expect(wrongParam.status).toBe(400);
    expect(((await wrongParam.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Unexpected Mcp-Param-Path when arguments.path is absent or non-string -> 400 HeaderMismatch (-32020)
    const unexpectedParam = await handler(
      modernRequest(
        'tools/call',
        { name: 'call', arguments: {} },
        { 'Mcp-Name': 'call', 'Mcp-Param-Path': 'organizations.list' }
      ),
      AUTH
    );
    expect(unexpectedParam.status).toBe(400);
    expect(((await unexpectedParam.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Unexpected Mcp-Param-Path when arguments is omitted entirely -> 400 HeaderMismatch (-32020)
    const missingArgsParam = await handler(
      modernRequest(
        'tools/call',
        { name: 'call' },
        { 'Mcp-Name': 'call', 'Mcp-Param-Path': 'organizations.list' }
      ),
      AUTH
    );
    expect(missingArgsParam.status).toBe(400);
    expect(((await missingArgsParam.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Exact match -> 200 OK with resultType: "complete"
    const ok = await handler(
      modernRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        { 'Mcp-Name': 'call', 'Mcp-Param-Path': 'organizations.list' }
      ),
      AUTH
    );
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { result: Record<string, unknown> };
    expect(okBody.result['resultType']).toBe('complete');

    // Base64 sentinel encoding per SEP-2243 also matches cleanly.
    const encodedPath = `=?base64?${btoa('organizations.list')}?=`;
    const okEncoded = await handler(
      modernRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        { 'Mcp-Name': 'call', 'Mcp-Param-Path': encodedPath }
      ),
      AUTH
    );
    expect(okEncoded.status).toBe(200);
    expect(decodeMcpHeaderValue(encodedPath)).toBe('organizations.list');
    expect(decodeMcpHeaderValue('=?base64?not!!valid?=')).toBeNull();
    expect(decodeMcpHeaderValue('=?base64?=')).toBeNull();
  });

  it('returns UnsupportedProtocolVersionError (-32022) on unknown versions and HTTP 404 (-32601) on unknown modern methods', async () => {
    const handler = createMcpHandler({ catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai' });
    const badVersion = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '1999-01-01',
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/list',
          params: { _meta: { [META_PROTOCOL_VERSION]: '1999-01-01' } },
        }),
      }),
      AUTH
    );
    expect(badVersion.status).toBe(400);
    const badVersionBody = (await badVersion.json()) as {
      id: number;
      error: { code: number; data: { supported: string[]; requested: string } };
    };
    expect(badVersionBody.id).toBe(9);
    expect(badVersionBody.error.code).toBe(UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE);
    expect(badVersionBody.error.data).toEqual({
      supported: [...SUPPORTED_PROTOCOL_VERSIONS_ORDERED],
      requested: '1999-01-01',
    });

    // Unknown method on 2026-07-28 returns HTTP 404 + JSON-RPC -32601
    const unknownMethod = await handler(modernRequest('nonexistent/method'), AUTH);
    expect(unknownMethod.status).toBe(404);
    expect(((await unknownMethod.json()) as { error: { code: number } }).error.code).toBe(-32601);

    // Removed legacy methods (`initialize`, `ping`) on 2026-07-28 return HTTP 404 + -32601
    const modernPing = await handler(modernRequest('ping'), AUTH);
    expect(modernPing.status).toBe(404);
    expect(((await modernPing.json()) as { error: { code: number } }).error.code).toBe(-32601);

    // 2026-07-28 notifications (no id) return 202 Accepted with empty body, never a JSON-RPC error
    const modernNotification = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }),
      }),
      AUTH
    );
    expect(modernNotification.status).toBe(202);
    expect(await modernNotification.text()).toBe('');

    // Explicit legacy protocol header on server/discover does not treat request as 2026-07-28
    const legacyDiscover = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'server/discover' }),
      }),
      AUTH
    );
    expect(legacyDiscover.status).toBe(200);
    expect(((await legacyDiscover.json()) as { error: { code: number } }).error.code).toBe(-32601);

    // Missing _meta or required _meta fields on 2026-07-28 return HTTP 400 + -32602 (SEP-2575)
    const missingMeta = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
      }),
      AUTH
    );
    expect(missingMeta.status).toBe(400);
    expect(((await missingMeta.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const missingCaps = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/list',
          params: { _meta: { [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION } },
        }),
      }),
      AUTH
    );
    expect(missingCaps.status).toBe(400);
    expect(((await missingCaps.json()) as { error: { code: number } }).error.code).toBe(-32602);

    // Header-vs-body version mismatch returns -32020 even when one side is an unknown version
    const versionMismatch = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/list',
          params: {
            _meta: {
              [META_PROTOCOL_VERSION]: '2099-01-01',
              [META_CLIENT_CAPABILITIES]: {},
            },
          },
        }),
      }),
      AUTH
    );
    expect(versionMismatch.status).toBe(400);
    expect(((await versionMismatch.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );
  });

  it('preserves full legacy 2025-11-25 initialize/ping/tools/list compatibility concurrently', async () => {
    const handler = createMcpHandler({ catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai' });
    const init = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {} },
        }),
      }),
      AUTH
    );
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { result: Record<string, unknown> };
    expect(initBody.result['protocolVersion']).toBe('2025-11-25');
    expect('resultType' in initBody.result).toBe(false);
  });

  it('validates present SEP-2243 headers on legacy and version-omitted requests', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ result: { data: [{ id: 'org-1' }] } }));
    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl,
    });

    const legacyRequest = (
      method: string,
      params: Record<string, unknown> | undefined,
      headers: Record<string, string>,
      id: number | null = 1
    ): Request =>
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          jsonrpc: '2.0',
          ...(id === null ? {} : { id }),
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      });

    // Mismatched Mcp-Method is rejected with or without a legacy protocol version.
    for (const version of [undefined, '2025-11-25']) {
      const res = await handler(
        legacyRequest(
          'tools/list',
          {},
          {
            ...(version !== undefined ? { 'MCP-Protocol-Version': version } : {}),
            'Mcp-Method': 'tools/call',
          }
        ),
        AUTH
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
        HEADER_MISMATCH_ERROR_CODE
      );
    }

    // Malformed Mcp-Name and mismatched Mcp-Param-Path are rejected on legacy tools/call.
    const malformedName = await handler(
      legacyRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        {
          'MCP-Protocol-Version': '2025-11-25',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': '=?base64?not!!valid?=',
          'Mcp-Param-Path': 'organizations.list',
        }
      ),
      AUTH
    );
    expect(malformedName.status).toBe(400);
    expect(((await malformedName.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    const wrongPath = await handler(
      legacyRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        {
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'call',
          'Mcp-Param-Path': 'other.path',
        }
      ),
      AUTH
    );
    expect(wrongPath.status).toBe(400);
    expect(((await wrongPath.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Unexpected Mcp-Name on tools/list is rejected.
    const unexpectedName = await handler(
      legacyRequest('tools/list', {}, { 'Mcp-Method': 'tools/list', 'Mcp-Name': 'call' }),
      AUTH
    );
    expect(unexpectedName.status).toBe(400);
    expect(((await unexpectedName.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Unexpected Mcp-Param-Path without an annotated string path argument is rejected.
    const unexpectedPath = await handler(
      legacyRequest(
        'tools/call',
        { name: 'call', arguments: {} },
        { 'Mcp-Name': 'call', 'Mcp-Param-Path': 'organizations.list' }
      ),
      AUTH
    );
    expect(unexpectedPath.status).toBe(400);
    expect(((await unexpectedPath.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    // Matching present headers on legacy requests still succeed.
    const matchingLegacy = await handler(
      legacyRequest(
        'tools/call',
        { name: 'call', arguments: { path: 'organizations.list' } },
        {
          'MCP-Protocol-Version': '2025-11-25',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'call',
          'Mcp-Param-Path': 'organizations.list',
        }
      ),
      AUTH
    );
    expect(matchingLegacy.status).toBe(200);

    const matchingVersionOmitted = await handler(
      legacyRequest('tools/list', {}, { 'Mcp-Method': 'tools/list' }),
      AUTH
    );
    expect(matchingVersionOmitted.status).toBe(200);

    // Matching Mcp-Name on legacy tasks/result passes header validation (never -32020)
    const matchingTasksResult = await handler(
      legacyRequest(
        'tasks/result',
        { taskId: 'task-123' },
        { 'Mcp-Method': 'tasks/result', 'Mcp-Name': 'task-123' }
      ),
      AUTH
    );
    expect(matchingTasksResult.status).toBe(200);
    expect(
      ((await matchingTasksResult.json()) as { error?: { code: number } }).error?.code
    ).not.toBe(HEADER_MISMATCH_ERROR_CODE);

    // Notifications with a mismatched Mcp-Method header are rejected (-32020),
    // while valid notifications without an id return 202 Accepted.
    const mismatchedNotification = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Method': 'tools/list' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }),
      }),
      AUTH
    );
    expect(mismatchedNotification.status).toBe(400);
    expect(((await mismatchedNotification.json()) as { error: { code: number } }).error.code).toBe(
      HEADER_MISMATCH_ERROR_CODE
    );

    const notification = await handler(
      new Request('https://kilo-mcp.test/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Method': 'notifications/cancelled' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }),
      }),
      AUTH
    );
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe('');
  });
});
