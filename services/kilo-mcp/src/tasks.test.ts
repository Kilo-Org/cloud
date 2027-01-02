import { describe, expect, it, vi } from 'vitest';
import catalogJson from '../catalog.json';
import { createMcpHandler } from './index';
import {
  getMcpTask,
  getMcpTaskResult,
  mapExecutionStatus,
  RELATED_TASK_META_KEY,
  TASKS_EXTENSION_ID,
} from './tasks';
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
} from './protocol-2026';
import type { Catalog, ForwardedAuth } from './types';
import {
  CLOUD_AGENT_EXECUTION_STATUSES,
  CLOUD_AGENT_MESSAGE_RESULT_STATUSES,
  CloudAgentTaskGetMessageResultOutputSchema,
  CloudAgentTaskGetSessionOutputSchema,
} from '../../../packages/session-ingest-contracts/src/cloud-agent-task-contracts';

const CATALOG = catalogJson as Catalog;
const CHILD_ID_1 = 'workspace_33333333-3333-4333-8333-333333333333';
const CHILD_ID_2 = 'workspace_44444444-4444-4444-8444-444444444444';
const CHILD_ID_3 = 'workspace_55555555-5555-4555-8555-555555555555';
const MSG_ID_1 = 'msg_0123456789abABCDEFGHIJKLM1';
const MSG_ID_2 = 'msg_0123456789abABCDEFGHIJKLM2';
const MSG_ID_3 = 'msg_0123456789abABCDEFGHIJKLM3';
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

/** Real `getSession` output only ever sets `execution.status` to `'pending' | 'running'` or `null` with `error: null`. */
function realGetSessionPayload(
  sessionId: string,
  initialMessageId: string,
  activeStatus: 'pending' | 'running' | null,
  opts: { title?: string; prompt?: string } = {}
) {
  return {
    sessionId,
    userId: 'u_owner',
    title: opts.title ?? 'Child task',
    initialMessageId,
    prompt: opts.prompt,
    execution:
      activeStatus === null
        ? null
        : {
            id: initialMessageId,
            status: activeStatus,
            startedAt: 1766145600000,
            lastHeartbeat: 1766145900000,
            processId: null,
            error: null,
            health: 'healthy' as const,
          },
  };
}

/** Real `GetMessageResultOutput` carries authoritative terminal status, assistant text, and failure details. */
function realMessageResultPayload(
  cloudAgentSessionId: string,
  messageId: string,
  status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted',
  opts: {
    assistantText?: string;
    failure?: { stage: string; code: string; retryable: boolean };
  } = {}
) {
  return {
    cloudAgentSessionId,
    messageId,
    status,
    createdAt: 1766145600000,
    ...(status === 'completed' || status === 'failed' || status === 'interrupted'
      ? { terminalAt: 1766145900000 }
      : { acceptedAt: 1766145650000 }),
    ...(opts.assistantText !== undefined
      ? { assistant: { messageId: `assistant_${messageId}`, text: opts.assistantText } }
      : {}),
    ...(opts.failure ? { failure: opts.failure } : {}),
  };
}

describe('MCP Tasks (io.modelcontextprotocol/tasks, SEP-1686)', () => {
  it('accepts every shared Cloud Agent status and rejects unknown statuses', () => {
    for (const status of CLOUD_AGENT_EXECUTION_STATUSES) {
      expect(
        CloudAgentTaskGetSessionOutputSchema.safeParse({
          sessionId: CHILD_ID_1,
          execution: {
            id: MSG_ID_1,
            status,
            startedAt: 1,
            lastHeartbeat: null,
            error: null,
          },
        }).success
      ).toBe(true);
    }
    expect(
      CloudAgentTaskGetSessionOutputSchema.safeParse({
        sessionId: CHILD_ID_1,
        execution: {
          id: MSG_ID_1,
          status: 'unknown',
          startedAt: 1,
          lastHeartbeat: null,
          error: null,
        },
      }).success
    ).toBe(false);

    for (const status of CLOUD_AGENT_MESSAGE_RESULT_STATUSES) {
      expect(
        CloudAgentTaskGetMessageResultOutputSchema.safeParse({
          cloudAgentSessionId: CHILD_ID_1,
          messageId: MSG_ID_1,
          status,
        }).success
      ).toBe(true);
    }
    expect(
      CloudAgentTaskGetMessageResultOutputSchema.safeParse({
        cloudAgentSessionId: CHILD_ID_1,
        messageId: MSG_ID_1,
        status: 'unknown',
      }).success
    ).toBe(false);
  });
  it('maps real getMessageResult statuses to SEP-1686 TaskStatus', () => {
    expect(mapExecutionStatus('queued')).toBe('working');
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

  it('bridges real listChildSessions, getSession (>16KiB prompt), getMessageResult terminal outcomes, and SEP-1686 rules', async () => {
    const sessions: Record<string, ReturnType<typeof realGetSessionPayload>> = {
      [CHILD_ID_1]: realGetSessionPayload(CHILD_ID_1, MSG_ID_1, 'running', {
        title: 'Running child',
        prompt: 'x'.repeat(24_000),
      }),
      [CHILD_ID_2]: realGetSessionPayload(CHILD_ID_2, MSG_ID_2, null, { title: 'Done child' }),
      [CHILD_ID_3]: realGetSessionPayload(CHILD_ID_3, MSG_ID_3, null, { title: 'Broken child' }),
    };
    const messageResults: Record<string, ReturnType<typeof realMessageResultPayload>> = {
      [MSG_ID_1]: realMessageResultPayload(CHILD_ID_1, MSG_ID_1, 'running'),
      [MSG_ID_2]: realMessageResultPayload(CHILD_ID_2, MSG_ID_2, 'completed', {
        assistantText: 'All checks passed and PR merged.',
      }),
      [MSG_ID_3]: realMessageResultPayload(CHILD_ID_3, MSG_ID_3, 'failed', {
        failure: { stage: 'agent_activity', code: 'assistant_error', retryable: false },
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
                  { cloudAgentSessionId: CHILD_ID_1, initialMessageId: MSG_ID_1 },
                  { cloudAgentSessionId: CHILD_ID_2, initialMessageId: MSG_ID_2 },
                  { cloudAgentSessionId: CHILD_ID_3, initialMessageId: MSG_ID_3 },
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
          ? sessions[rawInput.cloudAgentSessionId]
          : undefined;
        if (!payload) {
          return new Response(
            JSON.stringify({
              error: { message: 'Session not found', data: { code: 'NOT_FOUND', httpStatus: 404 } },
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ result: { data: payload } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getMessageResult') {
        const rawInput = JSON.parse(url.searchParams.get('input') ?? '{}') as {
          messageId?: string;
        };
        const payload = rawInput.messageId ? messageResults[rawInput.messageId] : undefined;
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

    // tasks/list reads real cloudAgentSessionId + initialMessageId -> hydrates authoritative status from getMessageResult
    const listed = (await rpc('tasks/list')) as {
      result: { tasks: Array<{ taskId: string; status: string }>; nextCursor?: string };
    };
    expect(listed.result.tasks).toMatchObject([
      { taskId: CHILD_ID_1, status: 'working' },
      { taskId: CHILD_ID_2, status: 'completed' },
      { taskId: CHILD_ID_3, status: 'failed' },
    ]);
    expect(listed.result.nextCursor).toBe(NEXT_CURSOR);

    // tasks/get parses >16 KiB prompt session cleanly and resolves status via getMessageResult
    const runningTask = (await rpc('tasks/get', { taskId: CHILD_ID_1 })) as {
      result: { taskId: string; status: string; pollInterval?: number };
    };
    expect(runningTask.result).toMatchObject({
      taskId: CHILD_ID_1,
      status: 'working',
      pollInterval: 5000,
    });

    // Unknown task ID maps upstream NOT_FOUND to -32602
    const unknownTask = (await rpc('tasks/get', {
      taskId: 'workspace_99999999-9999-4999-8999-999999999999',
    })) as { error: { code: number } };
    expect(unknownTask.error.code).toBe(-32602);

    // tasks/result blocks while running and returns assistant answer once completed
    let pollCount = 0;
    const transitioningFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(JSON.stringify({ result: { data: sessions[CHILD_ID_1] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      pollCount += 1;
      const msg =
        pollCount < 2
          ? realMessageResultPayload(CHILD_ID_1, MSG_ID_1, 'running')
          : realMessageResultPayload(CHILD_ID_1, MSG_ID_1, 'completed', {
              assistantText: 'Finished on poll 2',
            });
      return new Response(JSON.stringify({ result: { data: msg } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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
    expect(waited.content[0]!.text).toBe('Finished on poll 2');

    // Wait budget exhausted -> retryable -32000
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

    // tasks/result on completed task returns real assistant text
    const doneResult = (await rpc('tasks/result', { taskId: CHILD_ID_2 })) as {
      result: {
        content: Array<{ text: string }>;
        isError?: boolean;
        _meta: Record<string, unknown>;
      };
    };
    expect(doneResult.result._meta[RELATED_TASK_META_KEY]).toEqual({ taskId: CHILD_ID_2 });
    expect(doneResult.result.isError).toBeUndefined();
    expect(doneResult.result.content[0]!.text).toBe('All checks passed and PR merged.');

    // tasks/result on failed task sets isError: true and surfaces failure details
    const failedResult = (await rpc('tasks/result', { taskId: CHILD_ID_3 })) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(failedResult.result.isError).toBe(true);
    expect(failedResult.result.content[0]!.text).toContain('assistant_error');

    // tasks/cancel on an already-completed task rejects with -32602 per SEP-1686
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
            result: {
              data: { sessions: [{ cloudAgentSessionId: CHILD_ID_1, initialMessageId: MSG_ID_1 }] },
            },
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
            result: {
              data: { sessions: [{ cloudAgentSessionId: CHILD_ID_1, initialMessageId: MSG_ID_1 }] },
            },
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

  it('fails closed on tasks/cancel when interruptSession returns success:false or an unparseable body', async () => {
    for (const interruptBody of [
      { result: { data: { success: false, message: 'Cannot interrupt right now.' } } },
      { result: { data: { unexpected: 'shape' } } },
    ]) {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
          return new Response(
            JSON.stringify({
              result: {
                data: realGetSessionPayload(CHILD_ID_1, MSG_ID_1, 'running', {
                  title: 'Running child',
                }),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.pathname === '/api/trpc/cloudAgentNext.getMessageResult') {
          return new Response(
            JSON.stringify({
              result: {
                data: realMessageResultPayload(CHILD_ID_1, MSG_ID_1, 'running'),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.pathname === '/api/trpc/cloudAgentNext.interruptSession') {
          return new Response(JSON.stringify(interruptBody), {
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
      const res = (await (
        await handler(
          new Request('https://mcp.kiloapps.io/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tasks/cancel',
              params: { taskId: CHILD_ID_1 },
            }),
          }),
          CHILD_AUTH
        )
      ).json()) as { error?: { code: number } };
      expect(res.error?.code).toBe(-32000);

      // Modern 2026-07-28 tasks/cancel also fails closed when interruptSession returns success:false or bad shape
      const modernRes = (await (
        await handler(
          new Request('https://mcp.kiloapps.io/mcp', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
              'Mcp-Method': 'tasks/cancel',
              'Mcp-Name': CHILD_ID_1,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tasks/cancel',
              params: {
                taskId: CHILD_ID_1,
                _meta: {
                  [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
                  [META_CLIENT_INFO]: { name: 'modern-tasks-client', version: '1.0.0' },
                  [META_CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
                },
              },
            }),
          }),
          CHILD_AUTH
        )
      ).json()) as { error?: { code: number } };
      expect(modernRes.error?.code).toBe(-32000);
    }
  });

  it('forwards AbortSignal through fetchChildProcedure to the underlying fetch call', async () => {
    const controller = new AbortController();
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    let abortedWhileInFlight = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenSignals.push(init?.signal);
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(
          JSON.stringify({
            result: {
              data: realGetSessionPayload(CHILD_ID_1, MSG_ID_1, 'running', {
                title: 'Signal test',
              }),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // Verify that aborting the caller's AbortController immediately aborts
      // the signal forwarded to fetch while the request is in flight.
      controller.abort();
      abortedWhileInFlight = init?.signal?.aborted === true;
      return new Response(
        JSON.stringify({
          result: {
            data: realMessageResultPayload(CHILD_ID_1, MSG_ID_1, 'running'),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    await expect(
      getMcpTask(
        {
          auth: CHILD_AUTH,
          catalog: CATALOG,
          webBaseUrl: 'https://app.kilo.ai',
          fetchImpl,
          signal: controller.signal,
        },
        CHILD_ID_1
      )
    ).rejects.toThrow();
    expect(seenSignals.length).toBeGreaterThanOrEqual(2);
    expect(seenSignals.every(sig => sig instanceof AbortSignal)).toBe(true);
    expect(abortedWhileInFlight).toBe(true);
  });

  it('returns working before first dispatch when initialMessageId is absent, execution is null, and message history is empty', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessionId: CHILD_ID_1,
                title: 'Idle prepared session',
                execution: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getSessionMessagesPage') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                kind: 'success',
                messages: [],
                nextCursor: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const task = await getMcpTask(
      {
        auth: CHILD_AUTH,
        catalog: CATALOG,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl,
      },
      CHILD_ID_1
    );
    expect(task.status).toBe('working');
    expect(task.pollInterval).toBeGreaterThan(0);
  });

  it('resolves completed (and recovers messageId via getMessageResult) for finished sibling chats without initialMessageId', async () => {
    // Case A: page message carries a msg_* ID -> resolves authoritative outcome via getMessageResult
    const withMsgIdFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessionId: CHILD_ID_1,
                title: 'Sibling chat with msg id',
                execution: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getSessionMessagesPage') {
        const pageInput = JSON.parse(url.searchParams.get('input') ?? '{}') as {
          toolDisplay?: string;
        };
        expect(pageInput.toolDisplay).toBe('preview');
        return new Response(
          JSON.stringify({
            result: {
              data: {
                kind: 'success',
                // Native Kilo v2 message shape `{ message: { id, type } }` with a trailing
                // assistant reply whose msg_* ID must be skipped in favor of the user prompt ID.
                messages: [
                  { message: { id: MSG_ID_1, type: 'user' } },
                  { message: { id: MSG_ID_2, type: 'assistant' } },
                ],
                nextCursor: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getMessageResult') {
        const inputParam = JSON.parse(url.searchParams.get('input') ?? '{}') as {
          messageId?: string;
        };
        if (inputParam.messageId !== MSG_ID_1) {
          return new Response(
            JSON.stringify({
              error: { message: 'Message not found', data: { code: 'NOT_FOUND', httpStatus: 404 } },
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            result: {
              data: realMessageResultPayload(CHILD_ID_1, MSG_ID_1, 'completed', {
                assistantText: 'Sibling chat finished cleanly.',
              }),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const resolvedViaMsgId = await getMcpTask(
      {
        auth: CHILD_AUTH,
        catalog: CATALOG,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl: withMsgIdFetch,
      },
      CHILD_ID_1
    );
    expect(resolvedViaMsgId.status).toBe('completed');
    expect(resolvedViaMsgId.pollInterval).toBeUndefined();
    // createdAt is only populated by the authoritative getMessageResult path when execution is null.
    expect(resolvedViaMsgId.createdAt).toBeDefined();

    // Case B: page has persisted messages without a msg_* ID -> still settles as completed instead of stuck working
    const withoutMsgIdFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessionId: CHILD_ID_1,
                title: 'Sibling chat with legacy messages',
                execution: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getSessionMessagesPage') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                kind: 'success',
                messages: [{ role: 'assistant', text: 'Done' }],
                nextCursor: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const settledFallback = await getMcpTask(
      {
        auth: CHILD_AUTH,
        catalog: CATALOG,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl: withoutMsgIdFetch,
      },
      CHILD_ID_1
    );
    expect(settledFallback.status).toBe('completed');
    expect(settledFallback.pollInterval).toBeUndefined();

    // Case C: recovered user msg_* ID returns NOT_FOUND from getMessageResult -> falls back to completed instead of -32602
    const recoveredNotFoundFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessionId: CHILD_ID_1,
                title: 'Sibling chat unindexed message',
                execution: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getSessionMessagesPage') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                kind: 'success',
                messages: [{ info: { id: MSG_ID_1, role: 'user' } }],
                nextCursor: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          error: { message: 'Message not found', data: { code: 'NOT_FOUND', httpStatus: 404 } },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const recoveredFallback = await getMcpTask(
      {
        auth: CHILD_AUTH,
        catalog: CATALOG,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl: recoveredNotFoundFetch,
      },
      CHILD_ID_1
    );
    expect(recoveredFallback.status).toBe('completed');
    expect(recoveredFallback.pollInterval).toBeUndefined();

    // Case D: persisted history ends with a failed native v2 message -> reports failed instead of masking as completed
    const failedHistoryFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessionId: CHILD_ID_1,
                title: 'Failed sibling chat',
                execution: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getSessionMessagesPage') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                kind: 'success',
                messages: [
                  {
                    message: {
                      type: 'assistant',
                      status: 'failed',
                      error: { message: 'Upstream sandbox crashed' },
                    },
                  },
                ],
                nextCursor: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const failedFallback = await getMcpTask(
      {
        auth: CHILD_AUTH,
        catalog: CATALOG,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl: failedHistoryFetch,
      },
      CHILD_ID_1
    );
    expect(failedFallback.status).toBe('failed');
    expect(failedFallback.statusMessage).toBe('Upstream sandbox crashed');

    // Case E: older message failed, latest retry succeeded -> reports completed (latest wins)
    const retriedSuccessFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                sessionId: CHILD_ID_1,
                title: 'Retried sibling chat',
                execution: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getSessionMessagesPage') {
        return new Response(
          JSON.stringify({
            result: {
              data: {
                kind: 'success',
                messages: [
                  {
                    message: {
                      type: 'assistant',
                      status: 'failed',
                      error: { message: 'Old transient failure' },
                    },
                  },
                  {
                    message: {
                      type: 'assistant',
                      status: 'completed',
                    },
                  },
                ],
                nextCursor: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const retriedFallback = await getMcpTask(
      {
        auth: CHILD_AUTH,
        catalog: CATALOG,
        webBaseUrl: 'https://app.kilo.ai',
        fetchImpl: retriedSuccessFetch,
      },
      CHILD_ID_1
    );
    expect(retriedFallback.status).toBe('completed');

    // Case F: interrupted native v2 (`error.type === 'aborted'`) and v1 (`MessageAbortedError` + `data.message`)
    // classify as 'cancelled' instead of 'failed'.
    for (const [entry, expectedMsg] of [
      [
        { message: { type: 'assistant', error: { type: 'aborted', message: 'Stopped by user' } } },
        'Stopped by user',
      ],
      [
        {
          info: {
            role: 'assistant',
            error: { name: 'MessageAbortedError', data: { message: 'Aborted turn' } },
          },
        },
        'Aborted turn',
      ],
    ] as const) {
      const abortedFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        );
        if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
          return new Response(
            JSON.stringify({
              result: {
                data: {
                  sessionId: CHILD_ID_1,
                  title: 'Aborted sibling chat',
                  execution: null,
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.pathname === '/api/trpc/cloudAgentNext.getSessionMessagesPage') {
          return new Response(
            JSON.stringify({
              result: {
                data: {
                  kind: 'success',
                  messages: [entry],
                  nextCursor: null,
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch;

      const abortedTask = await getMcpTask(
        {
          auth: CHILD_AUTH,
          catalog: CATALOG,
          webBaseUrl: 'https://app.kilo.ai',
          fetchImpl: abortedFetch,
        },
        CHILD_ID_1
      );
      expect(abortedTask.status).toBe('cancelled');
      expect(abortedTask.statusMessage).toBe(expectedMsg);
    }
  });

  it('implements SEP-2663 wire shapes on 2026-07-28 (empty capability, Mcp-Name=taskId, DetailedTask inlined result/error/inputRequests, tasks/update, tasks/cancel ack, CreateTaskResult)', async () => {
    const answered: Array<Record<string, unknown>> = [];
    const fetchPaths: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      fetchPaths.push(url.pathname);
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        const arg = JSON.parse(url.searchParams.get('input') ?? '{}') as {
          cloudAgentSessionId?: string;
        };
        if (arg.cloudAgentSessionId === CHILD_ID_1) {
          return Response.json({
            result: { data: realGetSessionPayload(CHILD_ID_1, MSG_ID_1, null, { title: 'Done' }) },
          });
        }
        if (arg.cloudAgentSessionId === CHILD_ID_2) {
          return Response.json({
            result: {
              data: realGetSessionPayload(CHILD_ID_2, MSG_ID_2, 'running', { title: 'Asking' }),
            },
          });
        }
        if (arg.cloudAgentSessionId === CHILD_ID_3) {
          return Response.json({
            result: {
              data: realGetSessionPayload(CHILD_ID_3, MSG_ID_3, null, { title: 'Failed' }),
            },
          });
        }
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getMessageResult') {
        const arg = JSON.parse(url.searchParams.get('input') ?? '{}') as {
          cloudAgentSessionId?: string;
        };
        if (arg.cloudAgentSessionId === CHILD_ID_1) {
          return Response.json({
            result: {
              data: realMessageResultPayload(CHILD_ID_1, MSG_ID_1, 'completed', {
                assistantText: 'All tests passed.',
              }),
            },
          });
        }
        if (arg.cloudAgentSessionId === CHILD_ID_2) {
          return Response.json({
            result: { data: realMessageResultPayload(CHILD_ID_2, MSG_ID_2, 'running') },
          });
        }
        if (arg.cloudAgentSessionId === CHILD_ID_3) {
          return Response.json({
            result: {
              data: realMessageResultPayload(CHILD_ID_3, MSG_ID_3, 'failed', {
                failure: { stage: 'sandbox', code: 'OOM', retryable: false },
              }),
            },
          });
        }
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getPendingInteractions') {
        return Response.json({
          result: {
            data: {
              interactions: [
                {
                  requestId: 'q_req_1',
                  questions: [
                    {
                      header: 'Deploy',
                      question: 'Deploy to staging?',
                      custom: false,
                      options: [{ label: 'Yes' }, { label: 'No' }],
                    },
                    {
                      header: 'Targets',
                      question: 'Select target regions',
                      multiple: true,
                      options: [{ label: 'fra1' }, { label: 'sfo1' }],
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.answerQuestion') {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        answered.push(JSON.parse(rawBody) as Record<string, unknown>);
        return Response.json({ result: { data: { ok: true } } });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.interruptSession') {
        return Response.json({ result: { data: { success: true, message: 'Stopped.' } } });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.prepareSession') {
        return Response.json({
          result: { data: { cloudAgentSessionId: CHILD_ID_2, status: 'queued' } },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl,
    });

    const modern = (
      method: string,
      params: Record<string, unknown> = {},
      extraHeaders: Record<string, string> = {},
      clientCaps: Record<string, unknown> = { extensions: { [TASKS_EXTENSION_ID]: {} } }
    ) =>
      handler(
        new Request('https://mcp.kiloapps.io/mcp', {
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
                [META_CLIENT_INFO]: { name: 'modern-tasks-client', version: '1.0.0' },
                [META_CLIENT_CAPABILITIES]: clientCaps,
              },
            },
          }),
        }),
        CHILD_AUTH
      );

    // 1. server/discover advertises empty {} for SEP-2663
    const disc = (await (await modern('server/discover')).json()) as {
      result: { capabilities: { extensions: Record<string, unknown> } };
    };
    expect(disc.result.capabilities.extensions[TASKS_EXTENSION_ID]).toEqual({});

    // 2. tasks/list and tasks/result return 404 -32601 in 2026-07-28
    const listRes = await modern('tasks/list');
    expect(listRes.status).toBe(404);
    expect(((await listRes.json()) as { error: { code: number } }).error.code).toBe(-32601);
    const resultRes = await modern('tasks/result', { taskId: CHILD_ID_1 });
    expect(resultRes.status).toBe(404);
    expect(((await resultRes.json()) as { error: { code: number } }).error.code).toBe(-32601);

    // 3. tasks/get requires Mcp-Name == taskId and inlines completed result + ttlMs
    const missingName = await modern('tasks/get', { taskId: CHILD_ID_1 });
    expect(missingName.status).toBe(400);
    expect(((await missingName.json()) as { error: { code: number } }).error.code).toBe(-32020);

    const completed = (await (
      await modern('tasks/get', { taskId: CHILD_ID_1 }, { 'Mcp-Name': CHILD_ID_1 })
    ).json()) as {
      result: {
        resultType: string;
        taskId: string;
        status: string;
        ttlMs: number | null;
        createdAt: string;
        lastUpdatedAt: string;
        result: { content: Array<{ text: string }> };
      };
    };
    expect(completed.result).toMatchObject({
      resultType: 'complete',
      taskId: CHILD_ID_1,
      status: 'completed',
      ttlMs: null,
      result: { content: [{ type: 'text', text: 'All tests passed.' }] },
    });
    expect(completed.result.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(completed.result.lastUpdatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // 4. failed child run maps to SEP-2663 completed + CallToolResult with isError: true
    const failed = (await (
      await modern('tasks/get', { taskId: CHILD_ID_3 }, { 'Mcp-Name': CHILD_ID_3 })
    ).json()) as {
      result: {
        status: string;
        statusMessage?: string;
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
    };
    expect(failed.result.status).toBe('completed');
    expect(failed.result.statusMessage).toContain('sandbox: OOM');
    expect(failed.result.result.isError).toBe(true);
    expect(failed.result.result.content[0]?.text).toContain('OOM');

    // 5. working child with pending questions surfaces status: 'input_required' + inputRequests
    //    honoring both `custom: false` (enum) and `multiple: true` (array without blocking custom values)
    const waiting = (await (
      await modern('tasks/get', { taskId: CHILD_ID_2 }, { 'Mcp-Name': CHILD_ID_2 })
    ).json()) as {
      result: {
        status: string;
        pollIntervalMs: number;
        inputRequests: Record<
          string,
          {
            method: string;
            params: { requestedSchema: { properties: Record<string, Record<string, unknown>> } };
          }
        >;
      };
    };
    expect(waiting.result.status).toBe('input_required');
    expect(waiting.result.pollIntervalMs).toBe(5000);
    expect(waiting.result.inputRequests['q_req_1']?.method).toBe('elicitation/create');
    const qProps = waiting.result.inputRequests['q_req_1']?.params.requestedSchema.properties;
    expect(qProps?.['q_0']).toMatchObject({ type: 'string', enum: ['Yes', 'No'] });
    // Multi-select with default custom:true emits a valid SEP-1330 multi-select enum array + optional custom string field
    expect(qProps?.['q_1']).toMatchObject({
      type: 'array',
      items: { type: 'string', enum: ['fra1', 'sfo1'] },
    });
    expect(qProps?.['q_1_custom']).toMatchObject({ type: 'string' });
    // Every emitted elicitation property must be a valid MCP primitive or multi-select enum
    for (const prop of Object.values(qProps ?? {})) {
      if (prop['type'] === 'array') {
        expect(
          Array.isArray((prop['items'] as Record<string, unknown> | undefined)?.['enum'])
        ).toBe(true);
      } else {
        expect(['string', 'number', 'integer', 'boolean']).toContain(prop['type']);
      }
    }

    // 6. tasks/update answers pending questions (combining multi-select + custom) and ignores unknown keys
    const updateStart = fetchPaths.length;
    const updated = (await (
      await modern(
        'tasks/update',
        {
          taskId: CHILD_ID_2,
          inputResponses: {
            q_req_1: {
              action: 'accept',
              content: { q_0: 'Yes', q_1: ['fra1'], q_1_custom: 'iad1' },
            },
            stale_key: { action: 'accept', content: { q_0: 'Ignored' } },
          },
        },
        { 'Mcp-Name': CHILD_ID_2 }
      )
    ).json()) as { result: { resultType: string } };
    expect(updated.result.resultType).toBe('complete');
    expect(fetchPaths.slice(updateStart)).toEqual([
      '/api/trpc/cloudAgentNext.getPendingInteractions',
      '/api/trpc/cloudAgentNext.answerQuestion',
    ]);
    expect(answered).toHaveLength(1);
    expect(answered[0]).toMatchObject({
      sessionId: CHILD_ID_2,
      questionId: 'q_req_1',
      answers: [['Yes'], ['fra1', 'iad1']],
    });

    // 7. tasks/cancel returns empty ack in 2026-07-28
    const cancelled = (await (
      await modern('tasks/cancel', { taskId: CHILD_ID_2 }, { 'Mcp-Name': CHILD_ID_2 })
    ).json()) as { result: { resultType: string; status?: string } };
    expect(cancelled.result.resultType).toBe('complete');
    expect(cancelled.result.status).toBeUndefined();

    // 8. spawn_session returns CreateTaskResult (resultType: 'task') when client declares tasks extension
    const spawned = (await (
      await modern(
        'tools/call',
        {
          name: 'spawn_session',
          arguments: {
            githubRepo: 'Kilo-Org/cloud',
            model: 'anthropic/claude-opus-5-5',
            mode: 'code',
            prompt: 'Run tests',
            operationKey: '77777777-7777-4777-8777-777777777777',
          },
        },
        { 'Mcp-Name': 'spawn_session' }
      )
    ).json()) as {
      result: { resultType: string; taskId: string; status: string; ttlMs: number | null };
    };
    expect(spawned.result).toMatchObject({
      resultType: 'task',
      taskId: CHILD_ID_2,
      status: 'working',
      ttlMs: null,
    });
  });

  it('propagates upstream errors from getPendingInteractions on tasks/update instead of silently acknowledging dropped answers', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return Response.json({
          result: { data: realGetSessionPayload(CHILD_ID_2, MSG_ID_2, 'running') },
        });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getMessageResult') {
        return Response.json({
          result: { data: realMessageResultPayload(CHILD_ID_2, MSG_ID_2, 'running') },
        });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getPendingInteractions') {
        return Response.json(
          {
            error: {
              message: 'Upstream failure',
              data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
            },
          },
          { status: 500 }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl,
    });
    const res = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'tasks/update',
          'Mcp-Name': CHILD_ID_2,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tasks/update',
          params: {
            taskId: CHILD_ID_2,
            inputResponses: { q_req_1: { action: 'accept', content: { q_0: 'Yes' } } },
            _meta: {
              [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
              [META_CLIENT_INFO]: { name: 'modern-tasks-client', version: '1.0.0' },
              [META_CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
            },
          },
        }),
      }),
      CHILD_AUTH
    );
    const body = (await res.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32000);
  });

  it('returns INVALID_PARAMS for unknown task ids on tasks/update without hydrating a snapshot', async () => {
    const fetchedPaths: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      fetchedPaths.push(url.pathname);
      if (url.pathname === '/api/trpc/cloudAgentNext.getPendingInteractions') {
        return Response.json(
          {
            error: {
              message: 'Session not found',
              data: { code: 'NOT_FOUND', httpStatus: 404 },
            },
          },
          { status: 404 }
        );
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const handler = createMcpHandler({
      catalog: CATALOG,
      webBaseUrl: 'https://app.kilo.ai',
      fetchImpl,
    });
    const res = await handler(
      new Request('https://mcp.kiloapps.io/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
          'Mcp-Method': 'tasks/update',
          'Mcp-Name': CHILD_ID_1,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tasks/update',
          params: {
            taskId: CHILD_ID_1,
            inputResponses: { q_req_1: { action: 'accept', content: { q_0: 'Yes' } } },
            _meta: {
              [META_PROTOCOL_VERSION]: MODERN_PROTOCOL_VERSION,
              [META_CLIENT_INFO]: { name: 'modern-tasks-client', version: '1.0.0' },
              [META_CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
            },
          },
        }),
      }),
      CHILD_AUTH
    );
    const body = (await res.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32602);
    expect(fetchedPaths).toEqual(['/api/trpc/cloudAgentNext.getPendingInteractions']);
  });

  it('uses a deterministic epoch fallback (never mis-decoding shifted msg_* prefixes into far-future years) when upstream timestamps are absent', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      );
      if (url.pathname === '/api/trpc/cloudAgentNext.getSession') {
        return Response.json({
          result: {
            data: { sessionId: CHILD_ID_1, initialMessageId: MSG_ID_1, execution: null },
          },
        });
      }
      if (url.pathname === '/api/trpc/cloudAgentNext.getMessageResult') {
        return Response.json({
          result: {
            data: { cloudAgentSessionId: CHILD_ID_1, messageId: MSG_ID_1, status: 'completed' },
          },
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const first = await getMcpTask(
      { auth: CHILD_AUTH, catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai', fetchImpl },
      CHILD_ID_1
    );
    const second = await getMcpTask(
      { auth: CHILD_AUTH, catalog: CATALOG, webBaseUrl: 'https://app.kilo.ai', fetchImpl },
      CHILD_ID_1
    );
    expect(first.createdAt).toBe('1970-01-01T00:00:00.000Z');
    expect(first.lastUpdatedAt).toBe('1970-01-01T00:00:00.000Z');
    expect(second.createdAt).toBe(first.createdAt);
  });
});
