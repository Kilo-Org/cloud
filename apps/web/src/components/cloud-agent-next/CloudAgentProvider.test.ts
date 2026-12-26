import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import { createSessionManager, createUserWebConnection } from '@kilocode/cloud-agent-sdk';
import type * as CloudAgentSdkModule from '@kilocode/cloud-agent-sdk';
import React, { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CloudAgentProvider, useManager } from './CloudAgentProvider';

const mockPrepareSessionMutate = jest.fn();
type CloudAgentSdk = typeof CloudAgentSdkModule;

jest.mock('@kilocode/cloud-agent-sdk', () => ({
  ...(jest.requireActual('@kilocode/cloud-agent-sdk') as CloudAgentSdk),
  createSessionManager: jest.fn(),
  createUserWebConnection: jest.fn(),
  createBrowserLifecycleHooks: jest.fn(() => ({})),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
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

function Probe() {
  seenManager = useManager();
  return null;
}

describe('CloudAgentProvider lifecycle', () => {
  let root: Root;
  let container: HTMLElement;
  let previous: Record<string, unknown>;
  let destroy: jest.Mock;
  let retain: jest.Mock;
  let release: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    seenManager = null;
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
    jest.mocked(createSessionManager).mockReturnValue({ destroy } as never);
    jest.mocked(createUserWebConnection).mockReturnValue({ retain } as never);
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

  it('normalizes prepare initial payloads through the shared SDK helper', async () => {
    mockPrepareSessionMutate.mockResolvedValueOnce({
      cloudAgentSessionId: 'agent_test',
      kiloSessionId: `ses_${'a'.repeat(26)}`,
    });
    mount();
    const config = jest.mocked(createSessionManager).mock.calls[0]?.[0] as unknown as {
      prepare: (input: unknown) => Promise<unknown>;
    };

    await config.prepare({
      mode: 'architect',
      initialPayload: {
        type: 'command',
        command: 'review',
        arguments: 'src',
        mode: 'architect',
        model: { providerID: 'kilo', modelID: 'kilo-auto/efficient' },
        variant: 'low',
      },
    });

    expect(mockPrepareSessionMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        initialPayload: {
          type: 'command',
          command: 'review',
          arguments: 'src',
          mode: 'plan',
          model: 'kilo-auto/efficient',
          variant: 'low',
        },
      })
    );
  });
});
