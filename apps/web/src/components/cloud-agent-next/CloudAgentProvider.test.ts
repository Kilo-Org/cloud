import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import { createSessionManager, createUserWebConnection } from '@kilocode/cloud-agent-sdk';
import React, { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as CloudAgentSdk from '@kilocode/cloud-agent-sdk';
import { CloudAgentProvider, useAuthRecovery, useManager } from './CloudAgentProvider';

jest.mock('@kilocode/cloud-agent-sdk', () => {
  const actual = jest.requireActual<typeof CloudAgentSdk>('@kilocode/cloud-agent-sdk');
  return {
    createSessionManager: jest.fn(),
    createUserWebConnection: jest.fn(),
    createBrowserLifecycleHooks: jest.fn(() => ({})),
    normalizeCloudAgentPayload: actual.normalizeCloudAgentPayload,
  };
});
const mockPrepareSessionMutate = jest.fn();
const mockCreateWebTicketMutate = jest.fn();
jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    activeSessions: { createWebTicket: { mutate: mockCreateWebTicketMutate } },
    cloudAgentNext: { prepareSession: { mutate: mockPrepareSessionMutate } },
  }),
  useTRPC: () => ({
    cloudAgentNext: {
      reportChatStreamTicketFailure: { mutationOptions: () => ({}) },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ mutate: jest.fn() }),
  useQueryClient: () => ({}),
}));
jest.mock('posthog-js/react', () => ({ usePostHog: () => null }));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  CLOUD_AGENT_NEXT_WS_URL: 'ws://localhost/cloud',
  SESSION_INGEST_WS_URL: 'ws://localhost/ingest',
}));
jest.mock('@kilocode/cloud-agent-sdk/background-activity', () => ({
  serializeBackgroundActivityReads: () => jest.fn(),
}));
jest.mock('./active-sessions-query', () => ({
  activeSessionsForResolution: () => ({}),
  useActiveSessionsBrowserFamily: () => null,
}));
jest.mock('./chat-stream-ticket', () => ({
  createStreamTicketAuthTracker: () => ({ current: { begin: () => () => {} } }),
  requestChatStreamTicket: jest.fn(),
  streamTicketAuthRequiredAtom: {},
}));
jest.mock('./worktree-review-send', () => ({
  createWorktreeReviewSend: () => ({}),
}));
jest.mock('./session-transcript-cache', () => ({
  createWebSessionTranscriptCache: () => ({
    read: jest.fn(),
    subscribe: jest.fn(),
    write: jest.fn(),
    invalidate: jest.fn(),
  }),
  transcriptCacheScope: () => ({}),
}));
jest.mock('./session-resolver', () => ({ createWebSessionResolver: () => ({}) }));
jest.mock('./workspace-session-cache', () => ({ cachedWorkspaceCloudSessionId: () => undefined }));
jest.mock('./fetched-session-data', () => ({ toFetchedSessionData: jest.fn() }));
jest.mock('./session-page-adapter', () => ({
  fetchWebCloudSessionSnapshotPage: jest.fn(),
  fetchWebSessionSnapshotPage: jest.fn(),
}));
jest.mock('./markdown-parse-cache', () => ({
  MarkdownParseCacheProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

let seenManager: ReturnType<typeof useManager> | null = null;
let seenAuthFailureAt: number | undefined;

function Probe() {
  seenManager = useManager();
  seenAuthFailureAt = useAuthRecovery().authFailureAt;
  return null;
}

describe('CloudAgentProvider lifecycle', () => {
  let root: Root;
  let container: HTMLElement;
  let previous: Record<string, unknown>;
  let destroy: jest.Mock;
  let retain: jest.Mock;
  let release: jest.Mock;
  let managerConfig: Parameters<typeof createSessionManager>[0] | null;
  let userWebConnectionConfig: Parameters<typeof createUserWebConnection>[0] | null;

  beforeEach(() => {
    jest.clearAllMocks();
    seenManager = null;
    seenAuthFailureAt = undefined;
    managerConfig = null;
    userWebConnectionConfig = null;
    const requireFromHere = createRequire(__filename);
    let linkedom: string;
    try {
      linkedom = requireFromHere.resolve('linkedom');
    } catch {
      linkedom = '../../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom';
    }
    const { parseHTML } = requireFromHere(linkedom) as {
      parseHTML: (html: string) => { window: Window; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    previous = {
      React: (globalThis as { React?: typeof React }).React,
      window: globalThis.window,
      document: globalThis.document,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, { React, window, document, IS_REACT_ACT_ENVIRONMENT: true });
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing root');
    container = rootElement;
    root = createRoot(container);

    destroy = jest.fn();
    release = jest.fn();
    retain = jest.fn(() => release);
    jest.mocked(createSessionManager).mockImplementation(config => {
      managerConfig = config;
      return { destroy } as never;
    });
    jest.mocked(createUserWebConnection).mockImplementation(config => {
      userWebConnectionConfig = config;
      return { retain } as never;
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    Object.assign(globalThis, previous);
  });

  function mount() {
    act(() => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(CloudAgentProvider, { userId: 'user-1', children: createElement(Probe) })
        )
      );
    });
  }

  it('keeps the manager live across StrictMode replay and disposes once on unmount', async () => {
    mount();
    const manager = jest.mocked(createSessionManager).mock.results[0]?.value;
    expect(seenManager).toBe(manager);
    expect(createSessionManager).toHaveBeenCalledTimes(1);
    expect(retain).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();

    await act(async () => {});
    expect(seenManager).toBe(manager);
    expect(retain).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();

    act(() => root.unmount());
    await act(async () => {});
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('advances auth failure state on a shape-envelope 401 ticket refusal', async () => {
    mount();
    const config = userWebConnectionConfig;
    if (!config) {
      throw new Error('Missing user web connection config');
    }
    expect(seenAuthFailureAt).toBe(0);

    mockCreateWebTicketMutate.mockRejectedValueOnce({ shape: { data: { httpStatus: 500 } } });
    await act(async () => {
      await expect(config.getAuthToken()).rejects.toEqual({ shape: { data: { httpStatus: 500 } } });
    });
    expect(seenAuthFailureAt).toBe(0);

    mockCreateWebTicketMutate.mockRejectedValueOnce({ shape: { data: { httpStatus: 401 } } });
    await act(async () => {
      await expect(config.getAuthToken()).rejects.toEqual({ shape: { data: { httpStatus: 401 } } });
    });
    expect(seenAuthFailureAt).toBeGreaterThan(0);
  });

  it('normalizes prepare command payloads through the shared SDK normalizer', async () => {
    mockPrepareSessionMutate.mockResolvedValue({
      cloudAgentSessionId: 'agent_00000000-0000-4000-8000-000000000001',
      kiloSessionId: 'ses_test_session_id_0000000001',
    });
    mount();
    const config = managerConfig;
    if (!config) {
      throw new Error('Missing manager config');
    }

    await config.prepare({
      prompt: 'compact',
      mode: 'code',
      model: 'gpt-4',
      initialPayload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
        mode: 'architect',
        model: { providerID: 'kilo', modelID: 'gpt-4' },
        variant: 'high',
      },
    });

    expect(mockPrepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        initialPayload: {
          type: 'command',
          command: 'compact',
          arguments: '--aggressive',
          mode: 'architect',
          model: 'gpt-4',
          variant: 'high',
        },
      })
    );
  });
});
