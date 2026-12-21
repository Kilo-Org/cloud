import { describe, expect, it } from 'vitest';
import catalogJson from '../catalog.json';
import { createMcpHandler } from './index';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import type { Catalog, ForwardedAuth } from './types';

const CATALOG = catalogJson as Catalog;

const USER_AUTH: ForwardedAuth = {
  authorization: 'Bearer tok',
  organizationId: 'org-123',
  kiloUserId: 'u_1',
  clientId: 'c_1',
};

const CHILD_AUTH: ForwardedAuth = {
  authorization: 'Bearer tok',
  kiloUserId: 'u_owner',
  clientId: 'cloud-agent',
  cloudAgentAuthority: {
    version: 1,
    ownerId: 'u_owner',
    organizationId: null,
    parentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    authorizationId: '22222222-2222-4222-8222-222222222222',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  },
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

describe('MCP Prompts (prompts/list, prompts/get) and Tool Metadata Parity', () => {
  const handler = createMcpHandler({
    catalog: CATALOG,
    webBaseUrl: 'https://app.kilo.ai',
    fetchImpl: async () => Response.json({ result: { data: { allowed: true } } }),
  });

  it('advertises prompts and completions capabilities and lists scope-appropriate prompts', async () => {
    const discover = (await (await handler(modernRpc('server/discover'), USER_AUTH)).json()) as {
      result: { capabilities: { prompts?: unknown; completions?: unknown } };
    };
    expect(discover.result.capabilities.prompts).toEqual({});
    expect(discover.result.capabilities.completions).toEqual({});

    const generalList = (await (await handler(modernRpc('prompts/list'), USER_AUTH)).json()) as {
      result: {
        resultType: string;
        ttlMs: number;
        cacheScope: string;
        prompts: Array<{ name: string; title: string }>;
      };
    };
    expect(generalList.result.resultType).toBe('complete');
    expect(generalList.result.cacheScope).toBe('private');
    expect(generalList.result.prompts.map(p => p.name)).toEqual([
      'explore-api-area',
      'usage-and-billing-summary',
      'organization-audit',
    ]);

    const childList = (await (await handler(modernRpc('prompts/list'), CHILD_AUTH)).json()) as {
      result: { prompts: Array<{ name: string }> };
    };
    expect(childList.result.prompts.map(p => p.name)).toEqual(['orchestrate-child-task']);
  });

  it('renders prompts/get with Mcp-Name validation, rejects missing required args, and completes prompt arguments', async () => {
    const ok = (await (
      await handler(
        modernRpc(
          'prompts/get',
          { name: 'explore-api-area', arguments: { area: 'models' } },
          { 'Mcp-Name': 'explore-api-area' }
        ),
        USER_AUTH
      )
    ).json()) as {
      result: {
        resultType: string;
        messages: Array<{ role: string; content: { type: string; text: string } }>;
      };
    };
    expect(ok.result.resultType).toBe('complete');
    expect(ok.result.messages[0]?.content.text).toContain('kilo://catalog/models');

    const missingArg = (await (
      await handler(
        modernRpc('prompts/get', { name: 'explore-api-area' }, { 'Mcp-Name': 'explore-api-area' }),
        USER_AUTH
      )
    ).json()) as { error: { code: number } };
    expect(missingArg.error.code).toBe(-32602);

    const unknownPrompt = (await (
      await handler(
        modernRpc('prompts/get', { name: 'does-not-exist' }, { 'Mcp-Name': 'does-not-exist' }),
        USER_AUTH
      )
    ).json()) as { error: { code: number } };
    expect(unknownPrompt.error.code).toBe(-32602);

    const comp = (await (
      await handler(
        modernRpc('completion/complete', {
          ref: { type: 'ref/prompt', name: 'explore-api-area' },
          argument: { name: 'area', value: 'mod' },
        }),
        USER_AUTH
      )
    ).json()) as { result: { completion: { values: string[] } } };
    expect(comp.result.completion.values).toContain('models');
  });

  it('publishes SEP-973 title on every child-session tool and structuredContent on generate_message_id', async () => {
    const listRes = (await (await handler(modernRpc('tools/list'), CHILD_AUTH)).json()) as {
      result: { tools: Array<{ name: string; title?: string; outputSchema?: unknown }> };
    };
    expect(listRes.result.tools.length).toBeGreaterThan(20);
    for (const tool of listRes.result.tools) {
      expect(tool.title, `missing title on ${tool.name}`).toBeTruthy();
    }
    const genTool = listRes.result.tools.find(t => t.name === 'generate_message_id');
    expect(genTool?.outputSchema).toBeDefined();
    const searchModelsTool = listRes.result.tools.find(t => t.name === 'search_models');
    expect(searchModelsTool?.outputSchema).toBeDefined();

    const genRes = (await (
      await handler(
        modernRpc(
          'tools/call',
          { name: 'generate_message_id', arguments: {} },
          { 'Mcp-Name': 'generate_message_id' }
        ),
        CHILD_AUTH
      )
    ).json()) as {
      result: { structuredContent?: { messageId?: string }; content: Array<{ text: string }> };
    };
    expect(genRes.result.structuredContent?.messageId).toMatch(/^msg_/);
    expect(JSON.parse(genRes.result.content[0]?.text ?? '{}')).toEqual(
      genRes.result.structuredContent
    );
  });
});
