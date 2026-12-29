import React from 'react';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { ServiceFetchTimeoutError } from '@/lib/bounded-service-fetch';
import type { PrefetchedCloudChat as PrefetchedCloudChatComponent } from './PrefetchedCloudChat';
import type { PrefetchedCliSession } from '@/routers/cli-sessions-v2-router';

Object.assign(globalThis, { React });

const kiloSessionId = 'ses_12345678901234567890123456';
const cloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000001';
const organizationId = '00000000-0000-4000-8000-0000000000aa';

const mockLoadAuthorizedCliSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadRuntimeState = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadCliMessagesPage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadPersonalPage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadOrgPage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCaptureException = jest.fn();
const mockAfter = jest.fn();
const mockCreateTRPCContext = jest.fn<(opts?: unknown) => Promise<{ user: { id: string } }>>();

jest.mock('next/server', () => ({ after: mockAfter }));
jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: (opts?: unknown) => mockCreateTRPCContext(opts),
}));
jest.mock('@/routers/cli-sessions-v2-router', () => ({
  loadAuthorizedCliSession: (...args: unknown[]) => mockLoadAuthorizedCliSession(...args),
  readCliSessionRuntimeState: (...args: unknown[]) => mockReadRuntimeState(...args),
  readCliSessionMessagesPageForSession: (...args: unknown[]) => mockReadCliMessagesPage(...args),
}));
jest.mock('@/routers/cloud-agent-next-router', () => ({
  readCloudAgentSessionMessagesPageForSession: (...args: unknown[]) =>
    mockReadPersonalPage(...args),
}));
jest.mock('@/routers/organizations/organization-cloud-agent-next-router', () => ({
  readOrganizationCloudAgentSessionMessagesPage: (...args: unknown[]) => mockReadOrgPage(...args),
}));

let PrefetchedCloudChat: typeof PrefetchedCloudChatComponent;

beforeAll(async () => {
  ({ PrefetchedCloudChat } = await import('./PrefetchedCloudChat'));
});

function sessionRow(overrides: Record<string, unknown> = {}): PrefetchedCliSession {
  return {
    session_id: kiloSessionId,
    kilo_user_id: 'oauth/test',
    organization_id: null,
    cloud_agent_session_id: cloudAgentSessionId,
    cloud_agent_worktree_id: null,
    parent_session_id: null,
    ...overrides,
  } as PrefetchedCliSession;
}

function loaded(overrides: Record<string, unknown> = {}): PrefetchedCliSession {
  return sessionRow(overrides);
}

function previewPage() {
  return {
    kind: 'success',
    source: { version: 'v1' },
    info: { id: kiloSessionId },
    messages: [
      {
        info: {
          id: 'msg_1',
          sessionID: kiloSessionId,
          role: 'user',
          time: { created: 1 },
          agent: 'code',
          model: { providerID: 'kilo', modelID: 'kilo/fake' },
        },
        parts: [
          { id: 'prt_1', sessionID: kiloSessionId, messageID: 'msg_1', type: 'text', text: 'hi' },
        ],
      },
    ],
    nextCursor: null,
    omittedItemCount: 0,
    updateCursor: 7,
    totalCostMicrodollars: 0,
  };
}

async function flushTicks(count = 12) {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

async function seededPage(
  organization: string | null,
  prefetchedSession?: Parameters<typeof PrefetchedCloudChat>[0]['prefetchedSession'],
  resolvedAuth?: Parameters<typeof PrefetchedCloudChat>[0]['resolvedAuth']
) {
  const element = await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: organization,
    prefetchedSession,
    resolvedAuth,
    children: null,
  });
  const { QueryClient, hydrate } = await import('@tanstack/react-query');
  const client = new QueryClient();
  hydrate(client, element.props.state);
  const { transcriptCacheKey, transcriptCacheScope } = await import('../session-transcript-cache');
  const page = client.getQueryData<{
    messages: unknown[];
    nextCursor?: string | null;
    omittedItemCount?: number;
    sessionConfig?: unknown;
  }>(transcriptCacheKey(transcriptCacheScope('oauth/test', organization), kiloSessionId));
  client.clear();
  return page;
}

describe('chat server prefetch', () => {
  beforeEach(() => {
    mockCaptureException.mockClear();
    mockAfter.mockClear();
    mockCreateTRPCContext.mockReset();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'oauth/test' } });
    mockLoadAuthorizedCliSession.mockReset();
    mockLoadAuthorizedCliSession.mockResolvedValue(loaded());
    mockReadRuntimeState.mockReset();
    mockReadRuntimeState.mockResolvedValue(null);
    mockReadCliMessagesPage.mockReset();
    mockReadPersonalPage.mockReset();
    mockReadOrgPage.mockReset();
    mockReadPersonalPage.mockResolvedValue(previewPage());
    mockReadOrgPage.mockResolvedValue(previewPage());
  });

  it('seeds a Cloud Agent chat from the preview history the browser reads', async () => {
    const page = await seededPage(null);

    expect(mockLoadAuthorizedCliSession).toHaveBeenCalledTimes(1);
    expect(mockLoadAuthorizedCliSession).toHaveBeenCalledWith(
      expect.anything(),
      kiloSessionId,
      null,
      undefined
    );
    expect(mockReadPersonalPage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rootKiloSessionId: kiloSessionId,
        input: { sessionId: cloudAgentSessionId, toolDisplay: 'preview', limit: 50 },
      })
    );
    expect(mockReadCliMessagesPage).not.toHaveBeenCalled();
    expect(page?.messages).toHaveLength(1);
  });

  it('bounds the Cloud Agent read and seeded transcript to the cache tail', async () => {
    const messages = Array.from({ length: 100 }, (_, index) => ({
      info: {
        id: `msg_${index}`,
        sessionID: kiloSessionId,
        role: 'user',
        time: { created: index },
        agent: 'code',
        model: { providerID: 'kilo', modelID: 'kilo/fake' },
      },
      parts: [
        {
          id: `prt_${index}`,
          sessionID: kiloSessionId,
          messageID: `msg_${index}`,
          type: 'text',
          text: `message ${index}`,
        },
      ],
    }));
    mockReadPersonalPage.mockResolvedValue({ ...previewPage(), messages });

    const page = await seededPage(null);
    const messagesInPage = page?.messages as { info: { id: string } }[] | undefined;

    expect(mockReadPersonalPage.mock.calls[0]?.[1]).toMatchObject({
      input: { sessionId: cloudAgentSessionId, toolDisplay: 'preview', limit: 50 },
    });
    expect(messagesInPage).toHaveLength(50);
    expect(messagesInPage?.[0]?.info.id).toBe('msg_50');
    expect(messagesInPage?.at(-1)?.info.id).toBe('msg_99');
  });

  it('fills the cache tail across preview pages trimmed at a turn boundary', async () => {
    const message = (index: number) => ({
      info: {
        id: `msg_${index}`,
        sessionID: kiloSessionId,
        role: 'user',
        time: { created: index },
        agent: 'code',
        model: { providerID: 'kilo', modelID: 'kilo/fake' },
      },
      parts: [
        {
          id: `prt_${index}`,
          sessionID: kiloSessionId,
          messageID: `msg_${index}`,
          type: 'text',
          text: `message ${index}`,
        },
      ],
    });
    const messages = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, offset) => message(from + offset));
    mockReadPersonalPage
      .mockResolvedValueOnce({
        ...previewPage(),
        messages: messages(98, 100),
        nextCursor: 'older-1',
      })
      .mockResolvedValueOnce({
        ...previewPage(),
        messages: messages(50, 98),
        nextCursor: null,
      });

    const page = await seededPage(null);
    const messagesInPage = page?.messages as { info: { id: string } }[] | undefined;

    expect(mockReadPersonalPage).toHaveBeenCalledTimes(2);
    expect(mockReadPersonalPage.mock.calls[0]?.[1]).toMatchObject({
      input: { sessionId: cloudAgentSessionId, toolDisplay: 'preview', limit: 50 },
    });
    expect(mockReadPersonalPage.mock.calls[1]?.[1]).toMatchObject({
      input: {
        sessionId: cloudAgentSessionId,
        toolDisplay: 'preview',
        cursor: 'older-1',
        limit: 48,
      },
    });
    expect(messagesInPage).toHaveLength(50);
    expect(messagesInPage?.[0]?.info.id).toBe('msg_50');
    expect(messagesInPage?.at(-1)?.info.id).toBe('msg_99');
    expect(page?.nextCursor).toBeNull();
    expect(page?.omittedItemCount).toBe(0);
  });

  it('continues past empty older pages when filling the cache tail', async () => {
    const message = (index: number) => ({
      info: {
        id: `msg_${index}`,
        sessionID: kiloSessionId,
        role: 'user',
        time: { created: index },
        agent: 'code',
        model: { providerID: 'kilo', modelID: 'kilo/fake' },
      },
      parts: [
        {
          id: `prt_${index}`,
          sessionID: kiloSessionId,
          messageID: `msg_${index}`,
          type: 'text',
          text: `message ${index}`,
        },
      ],
    });
    const messages = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, offset) => message(from + offset));
    mockReadPersonalPage
      .mockResolvedValueOnce({
        ...previewPage(),
        messages: messages(99, 100),
        nextCursor: 'older-1',
      })
      .mockResolvedValueOnce({
        ...previewPage(),
        messages: [],
        nextCursor: 'older-2',
      })
      .mockResolvedValueOnce({
        ...previewPage(),
        messages: messages(50, 99),
        nextCursor: null,
      });

    const page = await seededPage(null);
    const messagesInPage = page?.messages as { info: { id: string } }[] | undefined;

    expect(mockReadPersonalPage).toHaveBeenCalledTimes(3);
    expect(mockReadPersonalPage.mock.calls[2]?.[1]).toMatchObject({
      input: {
        sessionId: cloudAgentSessionId,
        toolDisplay: 'preview',
        cursor: 'older-2',
        limit: 49,
      },
    });
    expect(messagesInPage).toHaveLength(50);
    expect(messagesInPage?.[0]?.info.id).toBe('msg_50');
    expect(messagesInPage?.at(-1)?.info.id).toBe('msg_99');
  });

  it('stops filling the cache tail when the cursor repeats', async () => {
    const message = (index: number) => ({
      info: {
        id: `msg_${index}`,
        sessionID: kiloSessionId,
        role: 'user',
        time: { created: index },
        agent: 'code',
        model: { providerID: 'kilo', modelID: 'kilo/fake' },
      },
      parts: [
        {
          id: `prt_${index}`,
          sessionID: kiloSessionId,
          messageID: `msg_${index}`,
          type: 'text',
          text: `message ${index}`,
        },
      ],
    });
    mockReadPersonalPage
      .mockResolvedValueOnce({
        ...previewPage(),
        messages: [message(9)],
        nextCursor: 'repeated',
      })
      .mockResolvedValueOnce({
        ...previewPage(),
        messages: [message(8)],
        nextCursor: 'repeated',
      })
      .mockResolvedValue(previewPage());

    const page = await seededPage(null);
    const messagesInPage = page?.messages as { info: { id: string } }[] | undefined;

    expect(mockReadPersonalPage).toHaveBeenCalledTimes(2);
    expect(messagesInPage?.map(item => item.info.id)).toEqual(['msg_8', 'msg_9']);
  });

  it('keeps the partial cache tail when an older page read fails', async () => {
    mockReadPersonalPage
      .mockResolvedValueOnce({
        ...previewPage(),
        nextCursor: 'older',
      })
      .mockResolvedValueOnce({ kind: 'invalid_data', message: 'Session history is unavailable' });

    const page = await seededPage(null);
    const messagesInPage = page?.messages as { info: { id: string } }[] | undefined;

    expect(mockReadPersonalPage).toHaveBeenCalledTimes(2);
    expect(messagesInPage?.map(item => item.info.id)).toEqual(['msg_1']);
  });

  it('keeps the partial cache tail when an older page read rejects', async () => {
    mockReadRuntimeState.mockResolvedValue({ environmentId: 'env_1' });
    mockReadPersonalPage
      .mockResolvedValueOnce({
        ...previewPage(),
        nextCursor: 'older',
      })
      .mockRejectedValueOnce(new TRPCError({ code: 'SERVICE_UNAVAILABLE' }));

    const page = await seededPage(null);
    const messagesInPage = page?.messages as { info: { id: string } }[] | undefined;

    expect(mockReadPersonalPage).toHaveBeenCalledTimes(2);
    expect(messagesInPage?.map(item => item.info.id)).toEqual(['msg_1']);
    expect(page?.sessionConfig).toBeDefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('reuses the page-loaded session row without another session lookup', async () => {
    const prefetched = loaded();
    mockLoadAuthorizedCliSession.mockResolvedValue(prefetched);

    const page = await seededPage(null, prefetched);

    expect(mockLoadAuthorizedCliSession).toHaveBeenCalledTimes(1);
    expect(mockLoadAuthorizedCliSession).toHaveBeenCalledWith(
      expect.anything(),
      kiloSessionId,
      null,
      prefetched
    );
    expect(page?.messages).toHaveLength(1);
  });

  it('seeds Cloud Agent composer settings from the runtime state', async () => {
    const runtimeState = {
      environmentId: 'env_1',
      mode: 'build',
      model: 'kilo/fake',
      variant: 'high',
      githubRepo: 'acme/repo',
      runtimeAgents: [{ name: 'reviewer', model: 'kilo/fake' }],
      preparedAt: '2026-01-01T00:00:00.000Z',
      initiatedAt: '2026-01-01T00:00:00.000Z',
    };
    mockReadRuntimeState.mockResolvedValue(runtimeState);
    const prefetched = loaded();
    mockLoadAuthorizedCliSession.mockResolvedValue(prefetched);

    const page = await seededPage(null, prefetched);

    expect(page?.messages).toHaveLength(1);
    expect((page as { sessionConfig?: unknown }).sessionConfig).toEqual({
      sessionId: cloudAgentSessionId,
      repository: 'acme/repo',
      mode: 'code',
      model: 'kilo/fake',
      providerID: null,
      variant: 'high',
      runtimeAgents: runtimeState.runtimeAgents,
    });
  });

  it('skips session loading when the page already knows the session is missing', async () => {
    expect(await seededPage(null, null)).toBeUndefined();
    expect(mockLoadAuthorizedCliSession).not.toHaveBeenCalled();
    expect(mockReadRuntimeState).not.toHaveBeenCalled();
    expect(mockReadPersonalPage).not.toHaveBeenCalled();
    expect(mockReadCliMessagesPage).not.toHaveBeenCalled();
  });

  it('reads an organization Cloud Agent chat through the organization helper', async () => {
    mockLoadAuthorizedCliSession.mockResolvedValue(loaded({ organization_id: organizationId }));

    await seededPage(organizationId);

    expect(mockReadOrgPage).toHaveBeenCalledWith(
      expect.anything(),
      {
        sessionId: cloudAgentSessionId,
        toolDisplay: 'preview',
        limit: 50,
        organizationId,
      },
      expect.anything()
    );
    expect(mockReadPersonalPage).not.toHaveBeenCalled();
  });

  it('starts runtime-state and transcript reads concurrently for Cloud Agent sessions', async () => {
    const runtime = Promise.withResolvers<unknown>();
    const transcript = Promise.withResolvers<unknown>();
    mockReadRuntimeState.mockReturnValue(runtime.promise);
    mockReadPersonalPage.mockReturnValue(transcript.promise);

    const pending = seededPage(null);
    try {
      await flushTicks();
      // Both legs must be in flight before either one resolves.
      expect(mockReadRuntimeState).toHaveBeenCalledTimes(1);
      expect(mockReadPersonalPage).toHaveBeenCalledTimes(1);
      expect(mockReadPersonalPage.mock.calls[0]?.[1]).toMatchObject({
        rootKiloSessionId: kiloSessionId,
      });

      runtime.resolve({ environmentId: 'env_1' });
      transcript.resolve(previewPage());
      const page = await pending;
      expect(page?.messages).toHaveLength(1);
    } finally {
      runtime.resolve(null);
      transcript.resolve(previewPage());
      await pending.catch(() => undefined);
    }
  });

  it('keeps the session-ingest page for chats without a Cloud Agent workspace', async () => {
    mockLoadAuthorizedCliSession.mockResolvedValue(loaded({ cloud_agent_session_id: null }));
    mockReadCliMessagesPage.mockResolvedValue({
      kiloSessionId,
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });

    await seededPage(null);

    expect(mockReadRuntimeState).not.toHaveBeenCalled();
    expect(mockReadCliMessagesPage).toHaveBeenCalledTimes(1);
    expect(mockReadCliMessagesPage.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ session_id: kiloSessionId })
    );
    expect(mockReadPersonalPage).not.toHaveBeenCalled();
  });

  it('seeds nothing for a chat in another account context', async () => {
    mockLoadAuthorizedCliSession.mockResolvedValue(null);

    expect(await seededPage(null)).toBeUndefined();
    expect(mockReadRuntimeState).not.toHaveBeenCalled();
    expect(mockReadCliMessagesPage).not.toHaveBeenCalled();
    expect(mockReadPersonalPage).not.toHaveBeenCalled();
    expect(mockReadOrgPage).not.toHaveBeenCalled();
  });

  it('seeds nothing when the history read answers a typed failure', async () => {
    mockReadPersonalPage.mockResolvedValue({
      kind: 'invalid_data',
      message: 'Session history is unavailable',
    });

    expect(await seededPage(null)).toBeUndefined();
    expect(mockReadPersonalPage).toHaveBeenCalledTimes(1);
  });

  it('does not capture a typed transcript timeout if it rejects before the prefetch cutoff', async () => {
    mockLoadAuthorizedCliSession.mockResolvedValue(loaded({ cloud_agent_session_id: null }));
    mockReadCliMessagesPage.mockRejectedValue(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', cause: new ServiceFetchTimeoutError(8_000) })
    );

    expect(await seededPage(null)).toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('still captures unexpected transcript unavailability', async () => {
    mockLoadAuthorizedCliSession.mockResolvedValue(loaded({ cloud_agent_session_id: null }));
    const error = new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
    mockReadCliMessagesPage.mockRejectedValue(error);

    expect(await seededPage(null)).toBeUndefined();
    expect(mockCaptureException).toHaveBeenCalledWith(error);
  });

  it('aborts both in-flight legs at the deadline without scheduling after()', async () => {
    const runtime = Promise.withResolvers<unknown>();
    const transcript = Promise.withResolvers<unknown>();
    mockReadRuntimeState.mockReturnValue(runtime.promise);
    mockReadPersonalPage.mockReturnValue(transcript.promise);
    jest.useFakeTimers();
    try {
      const pending = seededPage(null);
      await flushTicks();
      expect(mockReadRuntimeState).toHaveBeenCalledTimes(1);
      expect(mockReadPersonalPage).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1_500);

      expect(await pending).toBeUndefined();
      expect(mockAfter).not.toHaveBeenCalled();
      const runtimeSignal = mockReadRuntimeState.mock.calls[0]?.[2] as AbortSignal | undefined;
      expect(runtimeSignal?.aborted).toBe(true);
      const transcriptOptions = mockReadPersonalPage.mock.calls[0]?.[1] as {
        signal?: AbortSignal;
      };
      expect(transcriptOptions.signal?.aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();

      runtime.resolve({ environmentId: 'env_1' });
      transcript.resolve(previewPage());
      await flushTicks();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      runtime.resolve(null);
      transcript.resolve(previewPage());
      jest.useRealTimers();
    }
  });

  it('aborts the sibling leg and reports an unexpected early failure', async () => {
    const runtime = Promise.withResolvers<unknown>();
    const transcript = Promise.withResolvers<unknown>();
    const error = new Error('runtime exploded');
    mockReadRuntimeState.mockReturnValue(runtime.promise);
    mockReadPersonalPage.mockReturnValue(transcript.promise);
    try {
      const pending = seededPage(null);
      await flushTicks();
      expect(mockReadRuntimeState).toHaveBeenCalledTimes(1);
      expect(mockReadPersonalPage).toHaveBeenCalledTimes(1);

      runtime.reject(error);
      expect(await pending).toBeUndefined();
      const transcriptOptions = mockReadPersonalPage.mock.calls[0]?.[1] as {
        signal?: AbortSignal;
      };
      expect(transcriptOptions.signal?.aborted).toBe(true);
      expect(mockCaptureException).toHaveBeenCalledWith(error);
    } finally {
      transcript.resolve(previewPage());
      await flushTicks();
    }
  });

  it('aborts the sibling leg without reporting or seeding on an expected early failure', async () => {
    const runtime = Promise.withResolvers<unknown>();
    const transcript = Promise.withResolvers<unknown>();
    mockReadRuntimeState.mockReturnValue(runtime.promise);
    mockReadPersonalPage.mockReturnValue(transcript.promise);
    try {
      const pending = seededPage(null);
      await flushTicks();
      expect(mockReadRuntimeState).toHaveBeenCalledTimes(1);
      expect(mockReadPersonalPage).toHaveBeenCalledTimes(1);

      transcript.reject(new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' }));
      expect(await pending).toBeUndefined();
      const runtimeSignal = mockReadRuntimeState.mock.calls[0]?.[2] as AbortSignal | undefined;
      expect(runtimeSignal?.aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      runtime.resolve(null);
      await flushTicks();
    }
  });

  it('does not start a session read when the context resolves after the deadline', async () => {
    const context = Promise.withResolvers<{ user: { id: string } }>();
    mockCreateTRPCContext.mockReturnValue(context.promise);
    jest.useFakeTimers();
    try {
      const pending = seededPage(null);
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(1_500);

      expect(await pending).toBeUndefined();
      expect(mockAfter).not.toHaveBeenCalled();

      context.resolve({ user: { id: 'oauth/test' } });
      await flushTicks();
      expect(mockLoadAuthorizedCliSession).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('forwards the request-resolved auth to the prefetch context', async () => {
    const resolvedAuth = {
      user: { id: 'oauth/test' },
      authFailedResponse: null,
    } as never;

    await seededPage(null, undefined, resolvedAuth);

    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth });
  });
});
