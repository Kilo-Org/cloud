import { describe, expect, it } from 'vitest';
import { createMcpHandler } from './index';
import {
  CALL_RESULT_VIEWER_URI,
  CATALOG_EXPLORER_URI,
  MCP_APP_MIME_TYPE,
  MCP_APPS_EXTENSION_ID,
} from './mcp-apps';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import type { Catalog, ForwardedAuth } from './types';

const CATALOG: Catalog = {
  'models.list': {
    path: 'models.list',
    kind: 'query',
    summary: 'List available models.',
    tags: ['models'],
    searchBlob: 'models list',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
};

const AUTH: ForwardedAuth = {
  authorization: 'Bearer tok',
  kiloUserId: 'u_1',
  clientId: 'client_1',
};

describe('MCP Apps (io.modelcontextprotocol/ui, SEP-1865)', () => {
  const handler = createMcpHandler({ catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai' });

  it('advertises io.modelcontextprotocol/ui in both initialize and server/discover', async () => {
    const initRes = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      AUTH
    );
    const initBody = (await initRes.json()) as {
      result: { capabilities: { extensions: Record<string, unknown> } };
    };
    expect(initBody.result.capabilities.extensions[MCP_APPS_EXTENSION_ID]).toEqual({
      mimeTypes: [MCP_APP_MIME_TYPE],
    });

    const discRes = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'server/discover',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'server/discover',
          params: {
            _meta: {
              [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
              [META_CLIENT_INFO]: { name: 'test', version: '1.0.0' },
              [META_CLIENT_CAPABILITIES]: {},
            },
          },
        }),
      }),
      AUTH
    );
    const discBody = (await discRes.json()) as {
      result: { capabilities: { extensions: Record<string, unknown> } };
    };
    expect(discBody.result.capabilities.extensions[MCP_APPS_EXTENSION_ID]).toEqual({
      mimeTypes: [MCP_APP_MIME_TYPE],
    });
  });

  it('annotates search and call tools with _meta.ui.resourceUri', async () => {
    const res = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      }),
      AUTH
    );
    const body = (await res.json()) as {
      result: {
        tools: Array<{
          name: string;
          _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
        }>;
      };
    };
    const searchTool = body.result.tools.find(t => t.name === 'search');
    const callTool = body.result.tools.find(t => t.name === 'call');
    expect(searchTool?._meta?.ui).toEqual({
      resourceUri: CATALOG_EXPLORER_URI,
      visibility: ['model', 'app'],
    });
    expect(callTool?._meta?.ui).toEqual({
      resourceUri: CALL_RESULT_VIEWER_URI,
      visibility: ['model', 'app'],
    });
  });

  it('lists and serves sandboxed self-contained HTML views via resources/list and resources/read', async () => {
    const listRes = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/list', params: {} }),
      }),
      AUTH
    );
    const listBody = (await listRes.json()) as {
      result: { resources: Array<{ uri: string; mimeType: string; size: number }> };
    };
    const uris = listBody.result.resources.map(r => r.uri);
    expect(uris).toContain(CATALOG_EXPLORER_URI);
    expect(uris).toContain(CALL_RESULT_VIEWER_URI);

    for (const uri of [CATALOG_EXPLORER_URI, CALL_RESULT_VIEWER_URI]) {
      const readRes = await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 5,
            method: 'resources/read',
            params: { uri },
          }),
        }),
        AUTH
      );
      const readBody = (await readRes.json()) as {
        result: {
          contents: Array<{
            uri: string;
            mimeType: string;
            text: string;
            _meta: { ui: { csp: { connectDomains: string[]; resourceDomains: string[] } } };
          }>;
        };
      };
      const content = readBody.result.contents[0]!;
      expect(content.uri).toBe(uri);
      expect(content.mimeType).toBe(MCP_APP_MIME_TYPE);
      expect(content._meta.ui).toEqual({
        csp: {
          connectDomains: [],
          resourceDomains: [],
          frameDomains: [],
          baseUriDomains: [],
        },
        permissions: {},
        prefersBorder: true,
      });
      expect(content.text).toContain('ui/initialize');
      expect(content.text).toContain('ui/notifications/initialized');
      expect(content.text).toContain('ui/notifications/tool-input');
      expect(content.text).toContain('ui/notifications/tool-result');
      expect(content.text).toContain('ui/notifications/size-changed');
      expect(content.text).toContain('ui/resource-teardown');
      expect(content.text).toContain('ResizeObserver');
      expect(content.text).toContain('--color-text-primary');
      expect(content.text).toContain('containerDimensions');
      expect(content.text).toContain("document.documentElement.style.maxHeight = ''");
      expect(content.text).toContain('structuredContent');
      // Regression guard: initialized handshake must NOT require optional hostContext.
      expect(content.text).not.toContain('msg.result && msg.result.hostContext');
      expect(content.text).toContain('if (msg.id === 1 && msg.result)');
      // Security invariant: DOM-only rendering with no HTML-injection sinks and parent-source validation
      expect(content.text).toContain('ev.source !== window.parent');
      expect(content.text).toContain('textContent');
      expect(content.text).toContain('replaceChildren');
      for (const sink of [
        'innerHTML',
        'outerHTML',
        'insertAdjacentHTML',
        'document.write',
        'eval(',
        'new Function',
        'javascript:',
      ]) {
        expect(content.text).not.toContain(sink);
      }
    }
  });
});
