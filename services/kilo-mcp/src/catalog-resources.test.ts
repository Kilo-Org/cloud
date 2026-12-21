import { describe, expect, it } from 'vitest';
import { createMcpHandler } from './index';
import { CATALOG_AREA_TEMPLATE_URI, CATALOG_ENDPOINT_TEMPLATE_URI } from './catalog-resources';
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
    summary: 'List models.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    tags: ['models'],
    searchBlob: 'models list',
  },
  'models.preferred': {
    path: 'models.preferred',
    kind: 'query',
    summary: 'Get preferred models.',
    inputSchema: {},
    tags: ['models'],
    searchBlob: 'models preferred',
  },
  'organizations.list': {
    path: 'organizations.list',
    kind: 'query',
    summary: 'List organizations.',
    inputSchema: {},
    tags: ['organizations'],
    searchBlob: 'organizations list',
  },
  'admin.users.list': {
    path: 'admin.users.list',
    kind: 'query',
    summary: 'List all users (admin).',
    inputSchema: {},
    tags: ['admin'],
    searchBlob: 'admin users list',
    admin: true,
  },
};

const USER_AUTH: ForwardedAuth = {
  authorization: 'Bearer user-tok',
  kiloUserId: 'u_1',
  clientId: 'c_1',
  adminEnabled: false,
};

const ADMIN_AUTH: ForwardedAuth = {
  authorization: 'Bearer admin-tok',
  kiloUserId: 'u_admin',
  clientId: 'c_1',
  sessionId: 'sess-1',
  adminEnabled: true,
  adminEligible: true,
};

function modernRpc(
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
) {
  return new Request('https://mcp.kiloapps.io/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
      'Mcp-Method': method,
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
          [META_CLIENT_INFO]: { name: 'test', version: '1.0.0' },
          [META_CLIENT_CAPABILITIES]: {},
        },
      },
    }),
  });
}

describe('MCP Resource Templates (kilo://catalog/...) and Argument Completions', () => {
  const handler = createMcpHandler({ catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai' });

  it('lists catalog resource templates and serves area/endpoint reads while hiding guarded rows from non-admins', async () => {
    const tplRes = await handler(modernRpc('resources/templates/list'), USER_AUTH);
    const tplBody = (await tplRes.json()) as {
      result: { resourceTemplates: Array<{ uriTemplate: string }> };
    };
    expect(tplBody.result.resourceTemplates.map(t => t.uriTemplate)).toEqual([
      CATALOG_AREA_TEMPLATE_URI,
      CATALOG_ENDPOINT_TEMPLATE_URI,
    ]);

    const areaUri = 'kilo://catalog/models';
    const areaRes = await handler(
      modernRpc('resources/read', { uri: areaUri }, { 'Mcp-Name': areaUri }),
      USER_AUTH
    );
    const areaBody = (await areaRes.json()) as {
      result: {
        cacheScope: string;
        contents: Array<{ uri: string; mimeType: string; text: string }>;
      };
    };
    expect(areaBody.result.cacheScope).toBe('private');
    expect(areaBody.result.contents[0]?.mimeType).toBe('application/json');
    const areaData = JSON.parse(areaBody.result.contents[0]?.text ?? '{}') as {
      area: string;
      count: number;
      endpoints: Array<{ path: string }>;
    };
    expect(areaData.area).toBe('models');
    expect(areaData.count).toBe(2);
    expect(areaData.endpoints.map(e => e.path)).toEqual(['models.list', 'models.preferred']);

    const epUri = 'kilo://catalog/endpoint/models.list';
    const epRes = await handler(
      modernRpc('resources/read', { uri: epUri }, { 'Mcp-Name': epUri }),
      USER_AUTH
    );
    const epBody = (await epRes.json()) as { result: { contents: Array<{ text: string }> } };
    expect(JSON.parse(epBody.result.contents[0]?.text ?? '{}')).toMatchObject({
      path: 'models.list',
      kind: 'query',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    });

    // Fail-closed: non-admin cannot read guarded admin area or endpoint
    const hiddenArea = await handler(
      modernRpc(
        'resources/read',
        { uri: 'kilo://catalog/admin' },
        { 'Mcp-Name': 'kilo://catalog/admin' }
      ),
      USER_AUTH
    );
    expect(((await hiddenArea.json()) as { error: { code: number } }).error.code).toBe(-32602);

    // Opted-in admin CAN read guarded admin endpoint with requiresApproval: true
    const adminEpUri = 'kilo://catalog/endpoint/admin.users.list';
    const adminEp = await handler(
      modernRpc('resources/read', { uri: adminEpUri }, { 'Mcp-Name': adminEpUri }),
      ADMIN_AUTH
    );
    const adminEpBody = (await adminEp.json()) as { result: { contents: Array<{ text: string }> } };
    expect(JSON.parse(adminEpBody.result.contents[0]?.text ?? '{}')).toMatchObject({
      path: 'admin.users.list',
      requiresApproval: true,
    });
  });

  it('completes area names and endpoint paths via completion/complete respecting admin visibility', async () => {
    const userAreas = (await (
      await handler(
        modernRpc('completion/complete', {
          ref: { type: 'ref/resource', uri: CATALOG_AREA_TEMPLATE_URI },
          argument: { name: 'area', value: '' },
        }),
        USER_AUTH
      )
    ).json()) as { result: { completion: { values: string[]; total: number; hasMore: boolean } } };
    expect(userAreas.result.completion).toEqual({
      values: ['models', 'organizations'],
      total: 2,
      hasMore: false,
    });

    const adminAreas = (await (
      await handler(
        modernRpc('completion/complete', {
          ref: { type: 'ref/resource', uri: CATALOG_AREA_TEMPLATE_URI },
          argument: { name: 'area', value: 'ad' },
        }),
        ADMIN_AUTH
      )
    ).json()) as { result: { completion: { values: string[] } } };
    expect(adminAreas.result.completion.values).toEqual(['admin']);

    const pathComp = (await (
      await handler(
        modernRpc('completion/complete', {
          ref: { type: 'ref/resource', uri: CATALOG_ENDPOINT_TEMPLATE_URI },
          argument: { name: 'path', value: 'models.' },
        }),
        USER_AUTH
      )
    ).json()) as { result: { completion: { values: string[] } } };
    expect(pathComp.result.completion.values).toEqual(['models.list', 'models.preferred']);
  });
});
