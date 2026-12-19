import { describe, expect, it, vi } from 'vitest';
import catalogJson from '../catalog.json';
import { createMcpHandler } from './index';
import { mapChildSessionStatus, RELATED_TASK_META_KEY, TASKS_EXTENSION_ID } from './tasks';
import type { Catalog, ForwardedAuth } from './types';

const CATALOG = catalogJson as Catalog;
const CHILD_ID_1 = 'workspace_33333333-3333-4333-8333-333333333333';
const CHILD_ID_2 = 'workspace_44444444-4444-4444-8444-444444444444';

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

const GENERAL_AUTH: ForwardedAuth = {
  authorization: 'Bearer tok',
  kiloUserId: 'u_owner',
  clientId: 'client_1',
};

describe('MCP Tasks (io.modelcontextprotocol/tasks, SEP-1686)', () => {
  it('maps child session statuses accurately to SEP-1686 TaskStatus', () => {
    expect(mapChildSessionStatus('running')).toBe('working');
    expect(mapChildSessionStatus('waiting_for_input')).toBe('input_required');
    expect(mapChildSessionStatus('completed')).toBe('completed');
    expect(mapChildSessionStatus('failed')).toBe('failed');
    expect(mapChildSessionStatus('interrupted')).toBe('cancelled');
  });

  it('advertises io.modelcontextprotocol/tasks only on Cloud Agent authority connections', async () => {
    const handler = createMcpHandler({ catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai' });

    const childInit = (await (
      await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        }),
        CHILD_AUTH
      )
    ).json()) as { result: { capabilities: { extensions: Record<string, unknown> } } };
    expect(childInit.result.capabilities.extensions[TASKS_EXTENSION_ID]).toBeDefined();

    const generalInit = (await (
      await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
        }),
        GENERAL_AUTH
      )
    ).json()) as { result: { capabilities: { extensions: Record<string, unknown> } } };
    expect(generalInit.result.capabilities.extensions[TASKS_EXTENSION_ID]).toBeUndefined();

    // Non-Cloud-Agent connections get -32601 on tasks/list
    const refused = (await (
      await handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tasks/list', params: {} }),
        }),
        GENERAL_AUTH
      )
    ).json()) as { error: { code: number } };
    expect(refused.error.code).toBe(-32601);
  });

  it('bridges tasks/list, tasks/get, tasks/cancel, and tasks/result onto real child session procedures', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/trpc/cloudAgentNext.listChildSessions')) {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessions: [
                  {
                    sessionId: CHILD_ID_1,
                    status: 'running',
                    title: 'Fix auth bug',
                    createdAt: '2026-12-19T12:00:00Z',
                  },
                  {
                    sessionId: CHILD_ID_2,
                    status: 'completed',
                    title: 'Update docs',
                    createdAt: '2026-12-19T11:00:00Z',
                  },
                ],
                nextCursor: 'cur_2',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/trpc/cloudAgentNext.getSession')) {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessionId: CHILD_ID_1,
                status: 'completed',
                title: 'Fix auth bug',
                updatedAt: '2026-12-19T12:05:00Z',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/trpc/cloudAgentNext.interruptSession')) {
        return new Response(JSON.stringify({ result: { data: { interrupted: true } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl,
    });

    const rpc = (method: string, params: Record<string, unknown> = {}) =>
      handler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }),
        CHILD_AUTH
      ).then(r => r.json());

    const listed = (await rpc('tasks/list')) as {
      result: { tasks: Array<{ taskId: string; status: string }>; nextCursor?: string };
    };
    expect(listed.result.tasks).toMatchObject([
      { taskId: CHILD_ID_1, status: 'working' },
      { taskId: CHILD_ID_2, status: 'completed' },
    ]);
    expect(listed.result.nextCursor).toBe('cur_2');

    const fetched = (await rpc('tasks/get', { taskId: CHILD_ID_1 })) as {
      result: { taskId: string; status: string };
    };
    expect(fetched.result).toMatchObject({ taskId: CHILD_ID_1, status: 'completed' });

    const result = (await rpc('tasks/result', { taskId: CHILD_ID_1 })) as {
      result: { content: Array<{ text: string }>; _meta: Record<string, unknown> };
    };
    expect(result.result._meta[RELATED_TASK_META_KEY]).toEqual({ taskId: CHILD_ID_1 });
    expect(result.result.content[0]!.text).toContain('Fix auth bug');

    const cancelled = (await rpc('tasks/cancel', { taskId: CHILD_ID_1 })) as {
      result: { taskId: string; status: string };
    };
    expect(cancelled.result).toMatchObject({ taskId: CHILD_ID_1, status: 'cancelled' });
  });
});
