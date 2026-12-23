import React from 'react';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { ServiceFetchTimeoutError } from '@/lib/bounded-service-fetch';
import type { PrefetchedCloudChat as PrefetchedCloudChatComponent } from './PrefetchedCloudChat';

Object.assign(globalThis, { React });

const kiloSessionId = 'ses_12345678901234567890123456';
const cloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000001';
const organizationId = '00000000-0000-4000-8000-0000000000aa';

const mockGetSession = jest.fn<(input: unknown) => Promise<unknown>>();
const mockIngestPage = jest.fn<(input: unknown) => Promise<unknown>>();
const mockCloudPage = jest.fn<(input: unknown) => Promise<unknown>>();
const mockOrgCloudPage = jest.fn<(input: unknown) => Promise<unknown>>();
const mockCaptureException = jest.fn();
const mockAfter = jest.fn();
const mockCreateTRPCContext = jest.fn<(opts: unknown) => Promise<{ user: { id: string } }>>();
const mockGetCloudContextAuth =
  jest.fn<() => Promise<{ requestHeaders: Headers; resolvedAuth: unknown }>>();
const mockGetSessionOptions: Array<{ signal?: AbortSignal } | undefined> = [];
const mockIngestPageOptions: Array<{ signal?: AbortSignal } | undefined> = [];
const mockCloudPageOptions: Array<{ signal?: AbortSignal } | undefined> = [];
const mockOrgCloudPageOptions: Array<{ signal?: AbortSignal } | undefined> = [];

jest.mock('next/server', () => ({ after: mockAfter }));
jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: (opts: unknown) => mockCreateTRPCContext(opts),
}));
jest.mock('./request-auth', () => ({
  getCloudContextAuth: () => mockGetCloudContextAuth(),
}));
jest.mock('@/routers/root-router', () => ({
  rootRouter: {
    createCaller: (_context: unknown, options?: { signal?: AbortSignal }) => ({
      cliSessionsV2: {
        getWithRuntimeState: (input: unknown) => {
          mockGetSessionOptions.push(options);
          return mockGetSession(input);
        },
        getSessionMessagesPage: (input: unknown) => {
          mockIngestPageOptions.push(options);
          return mockIngestPage(input);
        },
      },
      cloudAgentNext: {
        getSessionMessagesPage: (input: unknown) => {
          mockCloudPageOptions.push(options);
          return mockCloudPage(input);
        },
      },
      organizations: {
        cloudAgentNext: {
          getSessionMessagesPage: (input: unknown) => {
            mockOrgCloudPageOptions.push(options);
            return mockOrgCloudPage(input);
          },
        },
      },
    }),
  },
}));

let PrefetchedCloudChat: typeof PrefetchedCloudChatComponent;

beforeAll(async () => {
  ({ PrefetchedCloudChat } = await import('./PrefetchedCloudChat'));
});

function session(overrides: Record<string, unknown> = {}) {
  return {
    cloud_agent_session_id: cloudAgentSessionId,
    title: 'Chat',
    organization_id: null,
    git_url: null,
    git_branch: null,
    cloud_agent_worktree_id: null,
    runtimeState: null,
    associatedPr: null,
    total_cost_microdollars: 0,
    ...overrides,
  };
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
    nextCursor: 'older',
    omittedItemCount: 0,
    updateCursor: 7,
    totalCostMicrodollars: 0,
  };
}

async function seededPage(organization: string | null) {
  const element = await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: organization,
    children: null,
  });
  const { QueryClient, hydrate } = await import('@tanstack/react-query');
  const client = new QueryClient();
  hydrate(client, element.props.state);
  const { transcriptCacheKey, transcriptCacheScope } = await import('../session-transcript-cache');
  const page = client.getQueryData<{ messages: unknown[] }>(
    transcriptCacheKey(transcriptCacheScope('oauth/test', organization), kiloSessionId)
  );
  client.clear();
  return page;
}

describe('chat server prefetch', () => {
  beforeEach(() => {
    mockCaptureException.mockClear();
    mockAfter.mockClear();
    mockCreateTRPCContext.mockReset();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'oauth/test' } });
    mockGetCloudContextAuth.mockReset();
    mockGetCloudContextAuth.mockResolvedValue({
      requestHeaders: new Headers(),
      resolvedAuth: { user: { id: 'oauth/test' }, authFailedResponse: null },
    });
    mockGetSessionOptions.length = 0;
    mockIngestPageOptions.length = 0;
    mockCloudPageOptions.length = 0;
    mockOrgCloudPageOptions.length = 0;
    mockGetSession.mockReset();
    mockIngestPage.mockReset();
    mockCloudPage.mockReset();
    mockOrgCloudPage.mockReset();
    mockCloudPage.mockResolvedValue(previewPage());
    mockOrgCloudPage.mockResolvedValue(previewPage());
  });

  it('seeds a Cloud Agent chat from the preview history the browser reads', async () => {
    mockGetSession.mockResolvedValue(session());

    const page = await seededPage(null);

    expect(mockCreateTRPCContext).toHaveBeenCalledWith({
      requestHeaders: expect.any(Headers),
      resolvedAuth: { user: { id: 'oauth/test' }, authFailedResponse: null },
    });
    expect(mockCloudPage).toHaveBeenCalledWith({
      sessionId: cloudAgentSessionId,
      toolDisplay: 'preview',
      limit: 100,
    });
    expect(mockIngestPage).not.toHaveBeenCalled();
    expect(page?.messages).toHaveLength(1);
  });

  it('reads an organization Cloud Agent chat through the organization procedure', async () => {
    mockGetSession.mockResolvedValue(session({ organization_id: organizationId }));

    await seededPage(organizationId);

    expect(mockOrgCloudPage).toHaveBeenCalledWith({
      sessionId: cloudAgentSessionId,
      toolDisplay: 'preview',
      limit: 100,
      organizationId,
    });
    expect(mockCloudPage).not.toHaveBeenCalled();
  });

  it('keeps the session-ingest page for chats without a Cloud Agent workspace', async () => {
    mockGetSession.mockResolvedValue(session({ cloud_agent_session_id: null }));
    mockIngestPage.mockResolvedValue({
      kiloSessionId,
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });

    await seededPage(null);

    expect(mockIngestPage).toHaveBeenCalledTimes(1);
    expect(mockCloudPage).not.toHaveBeenCalled();
  });

  it('seeds nothing for a chat in another account context', async () => {
    mockGetSession.mockResolvedValue(session({ organization_id: organizationId }));

    expect(await seededPage(null)).toBeUndefined();
    expect(mockCloudPage).not.toHaveBeenCalled();
    expect(mockOrgCloudPage).not.toHaveBeenCalled();
  });

  it('seeds nothing when the history read answers a typed failure', async () => {
    mockGetSession.mockResolvedValue(session());
    mockCloudPage.mockResolvedValue({
      kind: 'invalid_data',
      message: 'Session history is unavailable',
    });

    expect(await seededPage(null)).toBeUndefined();
    expect(mockCloudPage).toHaveBeenCalledTimes(1);
  });

  it('does not capture a typed transcript timeout if it rejects before the prefetch cutoff', async () => {
    mockGetSession.mockResolvedValue(session({ cloud_agent_session_id: null }));
    mockIngestPage.mockRejectedValue(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', cause: new ServiceFetchTimeoutError(8_000) })
    );

    expect(await seededPage(null)).toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('still captures unexpected transcript unavailability', async () => {
    mockGetSession.mockResolvedValue(session({ cloud_agent_session_id: null }));
    const error = new TRPCError({ code: 'SERVICE_UNAVAILABLE' });
    mockIngestPage.mockRejectedValue(error);

    expect(await seededPage(null)).toBeUndefined();
    expect(mockCaptureException).toHaveBeenCalledWith(error);
  });

  it('aborts the in-flight runtime read at the deadline without scheduling after()', async () => {
    const runtime = Promise.withResolvers<unknown>();
    mockGetSession.mockReturnValue(runtime.promise);
    jest.useFakeTimers();
    try {
      const pending = seededPage(null);
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(1_500);

      expect(await pending).toBeUndefined();
      expect(mockAfter).not.toHaveBeenCalled();
      expect(mockGetSessionOptions[0]?.signal?.aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();

      runtime.resolve(session());
      await Promise.resolve();
      await Promise.resolve();
      expect(mockCloudPage).not.toHaveBeenCalled();
      expect(mockIngestPage).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts an in-flight transcript read at the deadline and skips continuation pages', async () => {
    mockGetSession.mockResolvedValue(session());
    const transcript = Promise.withResolvers<unknown>();
    mockCloudPage.mockReturnValue(transcript.promise);
    jest.useFakeTimers();
    try {
      const pending = seededPage(null);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(1_500);

      expect(await pending).toBeUndefined();
      expect(mockAfter).not.toHaveBeenCalled();
      expect(mockCloudPageOptions[0]?.signal?.aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();

      transcript.resolve(previewPage());
      await Promise.resolve();
      await Promise.resolve();
      expect(mockCloudPage).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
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
      await Promise.resolve();
      await Promise.resolve();
      expect(mockGetSession).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
