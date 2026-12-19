import { describe, expect, it, vi } from 'vitest';
import catalogJson from '../catalog.json';
import { createMcpHandler } from './index';
import {
  getMcpTaskResult,
  mapExecutionStatus,
  RELATED_TASK_META_KEY,
  TASKS_EXTENSION_ID,
} from './tasks';
import type { Catalog, ForwardedAuth } from './types';

const CATALOG = catalogJson as Catalog;
const CHILD_ID_1 = 'workspace_33333333-3333-4333-8333-333333333333';
const CHILD_ID_2 = 'workspace_44444444-4444-4444-8444-444444444444';
const CHILD_ID_3 = 'workspace_55555555-5555-4555-8555-555555555555';
const NEXT_CURSOR = '66666666-6666-4666-8666-666666666666';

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

function realGetSessionPayload(
  sessionId: string,
  execStatus: 'pending' | 'running' | 'completed' | 'failed' | 'interrupted',
  opts: { title?: string; error?: string | null; prompt?: string } = {}
) {
  return {
    sessionId,
    userId: 'u_owner',
    title: opts.title ?? 'Child task',
    prompt: opts.prompt,
    execution: {
      id: `exec_${sessionId}`,
      status: execStatus,
      startedAt: 1766145600000,
      lastHeartbeat: 1766145900000,
      processId: null,
      error: opts.error ?? null,
      health: 'healthy' as const,
    },
  };
}

describe('MCP Tasks (io.modelcontextprotocol/tasks, SEP-1686)', () => {
  it('maps real baseGetSessionNextOutputSchema execution.status values to SEP-1686 TaskStatus', () => {
    expect(mapExecutionStatus('pending')).toBe('working');
    expect(mapExecutionStatus('running')).toBe('working');
    expect(mapExecutionStatus('completed')).toBe('completed');
    expect(mapExecutionStatus('failed')).toBe('failed');
    expect(mapExecutionStatus('interrupted')).toBe('cancelled');
  });

  it('advertises io.modelcontextprotocol/tasks (without unimplemented requests.tools.call) only on Cloud Agent authority connections', async () => {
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
    expect(childInit.result.capabilities.extensions[TASKS_EXTENSION_ID]).toEqual({
      list: {},
      cancel: {},
    });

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

  it('bridges real listChildSessionsOutput, baseGetSessionNextOutputSchema (including >16KiB prompts), and SEP-1686 cancel/result rules', async () => {
    const statuses: Record<string, ReturnType<typeof realGetSessionPayload>> = {
      [CHILD_ID_1]: realGetSessionPayload(CHILD_ID_1, 'running', {
        title: 'Running child',
        prompt: 'x'.repeat(24_000), // >16 KiB prompt must NOT truncate JSON parsing
      }),
      [CHILD_ID_2]: realGetSessionPayload(CHILD_ID_2, 'completed', { title: 'Done child' }),
      [CHILD_ID_3]: realGetSessionPayload(CHILD_ID_3, 'failed', {
        title: 'Broken child',
        error: 'Build failed',
      }),
    };

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.listChildSessions') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessions: [
                  { cloudAgentSessionId: CHILD_ID_1 },
                  { cloudAgentSessionId: CHILD_ID_2 },
                  { cloudAgentSessionId: CHILD_ID_3 },
                ],
                nextCursor: NEXT_CURSOR,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        const rawInput = JSON.parse(url.searchParams.get('input') ?? '{}') as {
          cloudAgentSessionId?: string;
        };
        const payload = rawInput.cloudAgentSessionId
          ? statuses[rawInput.cloudAgentSessionId]
          : undefined;
        return new Response(JSON.stringify({ result: { data: payload } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.interruptSession') {
        return new Response(
          JSON.stringify({
            result: { data: { success: true, message: 'Interrupted.', processesFound: 1 } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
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

    // tasks/list reads real `cloudAgentSessionId` and hydrates real `execution.status`
    const listed = (await rpc('tasks/list')) as {
      result: { tasks: Array<{ taskId: string; status: string }>; nextCursor?: string };
    };
    expect(listed.result.tasks).toMatchObject([
      { taskId: CHILD_ID_1, status: 'working' },
      { taskId: CHILD_ID_2, status: 'completed' },
      { taskId: CHILD_ID_3, status: 'failed' },
    ]);
    expect(listed.result.nextCursor).toBe(NEXT_CURSOR);

    // tasks/get parses >16 KiB prompt session cleanly via fetchCatalogCall
    const runningTask = (await rpc('tasks/get', { taskId: CHILD_ID_1 })) as {
      result: { taskId: string; status: string; pollInterval?: number };
    };
    expect(runningTask.result).toMatchObject({
      taskId: CHILD_ID_1,
      status: 'working',
      pollInterval: 5000,
    });

    // tasks/result blocks while task is working and returns the final payload once terminal
    let pollCount = 0;
    const transitioningFetch = vi.fn(async () => {
      pollCount += 1;
      const status = pollCount < 2 ? 'running' : 'completed';
      return new Response(
        JSON.stringify({
          result: {
            data: realGetSessionPayload(CHILD_ID_1, status, { title: 'Finished on poll 2' }),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const waited = await getMcpTaskResult(
      {
        auth: CHILD_AUTH,
        catalog: CATALOG,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl: transitioningFetch,
        resultPollIntervalMs: 10,
        resultMaxWaitMs: 500,
      },
      CHILD_ID_1
    );
    expect(pollCount).toBe(2);
    expect(waited._meta[RELATED_TASK_META_KEY]).toEqual({ taskId: CHILD_ID_1 });
    expect(waited.content[0]!.text).toContain('Finished on poll 2');

    // If task never reaches a terminal status within wait budget, tasks/result raises retryable -32000
    await expect(
      getMcpTaskResult(
        {
          auth: CHILD_AUTH,
          catalog: CATALOG,
          webBaseUrl: 'https://app.kilo.ai',
          fetchImpl,
          resultPollIntervalMs: 10,
          resultMaxWaitMs: 25,
        },
        CHILD_ID_1
      )
    ).rejects.toMatchObject({ code: -32000, data: { retryable: true, status: 'working' } });

    // tasks/result on a completed task returns final payload + related-task metadata
    const doneResult = (await rpc('tasks/result', { taskId: CHILD_ID_2 })) as {
      result: {
        content: Array<{ text: string }>;
        isError?: boolean;
        _meta: Record<string, unknown>;
      };
    };
    expect(doneResult.result._meta[RELATED_TASK_META_KEY]).toEqual({ taskId: CHILD_ID_2 });
    expect(doneResult.result.isError).toBeUndefined();
    expect(doneResult.result.content[0]!.text).toContain('Done child');

    // tasks/result on a failed task sets isError: true
    const failedResult = (await rpc('tasks/result', { taskId: CHILD_ID_3 })) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(failedResult.result.isError).toBe(true);
    expect(failedResult.result.content[0]!.text).toContain('Build failed');

    // tasks/cancel on an already-terminal task rejects with -32602 per SEP-1686
    const cancelTerminal = (await rpc('tasks/cancel', { taskId: CHILD_ID_2 })) as {
      error: { code: number };
    };
    expect(cancelTerminal.error.code).toBe(-32602);

    // tasks/cancel on a working task interrupts and returns cancelled
    const cancelled = (await rpc('tasks/cancel', { taskId: CHILD_ID_1 })) as {
      result: { taskId: string; status: string };
    };
    expect(cancelled.result).toMatchObject({ taskId: CHILD_ID_1, status: 'cancelled' });
  });

  it('skips NOT_FOUND children in tasks/list but propagates 500 upstream errors instead of returning empty tasks', async () => {
    const notFoundFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.listChildSessions') {
        return new Response(
          JSON.stringify({
            result: { data: { sessions: [{ cloudAgentSessionId: CHILD_ID_1 }] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          error: { message: 'Not found', data: { code: 'NOT_FOUND', httpStatus: 404 } },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const notFoundHandler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl: notFoundFetch,
    });
    const skipped = (await (
      await notFoundHandler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/list', params: {} }),
        }),
        CHILD_AUTH
      )
    ).json()) as { result: { tasks: unknown[] } };
    expect(skipped.result.tasks).toEqual([]);

    const errorFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.listChildSessions') {
        return new Response(
          JSON.stringify({
            result: { data: { sessions: [{ cloudAgentSessionId: CHILD_ID_1 }] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          error: {
            message: 'Internal failure',
            data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
          },
        }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const errorHandler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl: errorFetch,
    });
    const failed = (await (
      await errorHandler(
        new Request('https://mcp.kiloapps.io/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/list', params: {} }),
        }),
        CHILD_AUTH
      )
    ).json()) as { error?: { code: number } };
    expect(failed.error?.code).toBe(-32000);
  });
});
