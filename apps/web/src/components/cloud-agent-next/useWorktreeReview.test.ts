import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import type { StoredSession } from './types';
import type { PersistedWorktreeReviewDraft, WorktreeReviewScope } from './worktree-review-state';
import type { WorktreeReviewAnchor } from './worktree-review';
import type { WorktreeReviewSendApi, WorktreeReviewSubmission } from './worktree-review-send';
import type { useWorktreeReview as UseWorktreeReview } from './useWorktreeReview';
import type { WorktreeFileQuery } from '@kilocode/worker-utils/cloud-agent-worktree-changes';

const mockLoad = jest.fn<(key: string) => Promise<PersistedWorktreeReviewDraft | null>>();
const mockSave = jest.fn();
const mockClear = jest.fn();
const mockPersistence = { load: mockLoad, save: mockSave, clear: mockClear };

const mockParsePatchFiles = jest.fn<() => unknown[]>(() => []);
jest.mock('./worktree-review-persistence', () => ({
  createWorktreeReviewPersistence: () => mockPersistence,
  getWorktreeReviewPersistence: () => mockPersistence,
}));
jest.mock(
  '@pierre/diffs',
  () => ({
    SPLIT_WITH_NEWLINES: /(\r\n|\n|\r)/,
    parsePatchFiles: () => mockParsePatchFiles(),
    hydratePartialDiff: () => ({}),
  }),
  { virtual: true }
);
jest.mock('../../../node_modules/@pierre/diffs/dist/utils/iterateOverDiff.js', () => ({
  iterateOverDiff: () => [],
}));

const snapshot = {
  revision: 3,
  capturedAt: '2026-09-09T09:00:00.000Z',
  comparison: {
    baseRef: 'refs/remotes/origin/main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
  files: [{ path: 'src/example.ts', revision: 3 }] as Array<{
    path: string;
    revision: number;
    scope?: WorktreeFileQuery['scope'];
  }>,
  truncated: false,
};
const worktreeId = 'worktree_5b07b5d0-c89d-48b1-96c8-dde3ddcfb282';
const scope: WorktreeReviewScope = {
  userId: 'user-a',
  organizationId: undefined,
  workspaceScope: `worktree:${worktreeId}`,
};
const anchor: WorktreeReviewAnchor = {
  capture: {
    ...scope,
    sourceCloudAgentSessionId: 'workspace_target',
    ...snapshot,
  },
  path: 'src/example.ts',
  range: { side: 'additions', startLine: 4, endLine: 4 },
  quote: {
    source: 'saved-patch',
    lines: [{ lineNumber: 4, kind: 'addition', text: 'const value = 1;\n' }],
  },
};
const targetSession = {
  session_id: 'ses_target',
  organization_id: null,
  cloud_agent_worktree_id: worktreeId,
  cloud_agent_session_id: 'workspace_target',
  created_on_platform: 'cloud-agent-web',
  parent_session_id: null,
};
let mockSessionRows = [targetSession];
let mockSnapshot: typeof snapshot = snapshot;
let mockFetchQuery: (input?: unknown) => Promise<unknown> = async () => ({
  status: 'not_captured',
});
type MockSavedQuery = { queryKey?: unknown; enabled?: boolean };
let mockSavedDataUpdatedAt = Date.now();
const mockSavedRefetch = jest.fn(async () => ({
  data: { snapshot: mockSnapshot },
  isSuccess: true,
}));
const mockUseQueries = jest.fn(({ queries }: { queries: MockSavedQuery[] }) =>
  queries.map(() => ({
    data: { snapshot: mockSnapshot },
    isSuccess: true,
    dataUpdatedAt: mockSavedDataUpdatedAt,
    refetch: mockSavedRefetch,
  }))
);
const mockRawTrpcClient = {
  cloudAgentNext: {
    getWorktreeChanges: { query: jest.fn(async () => ({ snapshot: mockSnapshot })) },
  },
  organizations: {
    cloudAgentNext: {
      getWorktreeChanges: { query: jest.fn(async () => ({ snapshot: mockSnapshot })) },
    },
  },
};
const mockTrpc = {
  cliSessionsV2: {
    list: {
      queryOptions: jest.fn(() => ({ queryKey: ['sessions'] })),
    },
  },
  cloudAgentNext: {
    getWorktreeChanges: {
      queryOptions: jest.fn(() => ({ queryFn: async () => ({ snapshot: mockSnapshot }) })),
    },
    getWorktreeFile: {
      queryOptions: jest.fn<(input: unknown) => { queryKey: string[] }>(() => ({
        queryKey: ['file'],
      })),
    },
  },
  organizations: {
    cloudAgentNext: {
      getWorktreeChanges: {
        queryOptions: jest.fn(() => ({ queryFn: async () => ({ snapshot: mockSnapshot }) })),
      },
      getWorktreeFile: {
        queryOptions: jest.fn<(input: unknown) => { queryKey: string[] }>(() => ({
          queryKey: ['file'],
        })),
      },
    },
  },
};

const mockSessionsRefetch = jest.fn(async () => ({
  data: { cliSessions: mockSessionRows },
  isSuccess: true,
}));
let mockQueryResultOverride: {
  data?: { cliSessions: typeof mockSessionRows };
  isError: boolean;
} | null = null;
const mockUseQuery = jest.fn((options?: { enabled?: boolean }) =>
  mockQueryResultOverride
    ? { ...mockQueryResultOverride, refetch: mockSessionsRefetch }
    : {
        data: options?.enabled === false ? undefined : { cliSessions: mockSessionRows },
        isError: false,
        refetch: mockSessionsRefetch,
      }
);
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
  useRawTRPCClient: () => mockRawTrpcClient,
}));
jest.mock('@tanstack/react-query', () => ({
  skipToken: Symbol('skipToken'),
  useQueryClient: () => ({
    query: (options: unknown) => mockFetchQuery(options),
  }),
  useQuery: (options?: { enabled?: boolean }) => mockUseQuery(options),
  useQueries: (input: { queries: MockSavedQuery[] }) => mockUseQueries(input),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'HTMLAnchorElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window,
    document,
    HTMLElement: (window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    HTMLAnchorElement: (window as { HTMLAnchorElement: typeof HTMLAnchorElement })
      .HTMLAnchorElement,
    Element: (window as { Element: typeof Element }).Element,
    Node: (window as { Node: typeof Node }).Node,
    Event: (window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, key) => (globals[key] = value)),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushAsyncWork() {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  });
}

let useWorktreeReview!: typeof UseWorktreeReview;
let latest: ReturnType<typeof useWorktreeReview> | undefined;

function lastSavedQueries(): MockSavedQuery[] {
  const call = mockUseQueries.mock.calls[mockUseQueries.mock.calls.length - 1];
  return call?.[0]?.queries ?? [];
}

function lastQueryOptions(): { enabled?: boolean } | undefined {
  const call = mockUseQuery.mock.calls[mockUseQuery.mock.calls.length - 1];
  return call?.[0] as { enabled?: boolean } | undefined;
}

function Probe({ props }: { props: Parameters<typeof useWorktreeReview>[0] }) {
  latest = useWorktreeReview(props);
  return createElement('div');
}

const api = {} as WorktreeReviewSendApi;
const chats = [
  {
    sessionId: targetSession.session_id,
    repository: 'owner/repo',
    prompt: 'Target chat',
    mode: 'code',
    model: 'model-a',
    status: 'active',
    createdAt: snapshot.capturedAt,
    updatedAt: snapshot.capturedAt,
    messages: [],
    cloudAgentSessionId: targetSession.cloud_agent_session_id,
    createdOnPlatform: targetSession.created_on_platform,
    worktreeId,
  },
] as StoredSession[];

const otherSession = {
  ...targetSession,
  session_id: 'ses_other',
  cloud_agent_session_id: 'workspace_other',
};
const otherChat = {
  ...chats[0],
  sessionId: otherSession.session_id,
  prompt: 'Other chat',
  cloudAgentSessionId: otherSession.cloud_agent_session_id,
} as StoredSession;

const defaultProps: Parameters<typeof useWorktreeReview>[0] = {
  userId: scope.userId,
  organizationId: scope.organizationId,
  worktreeId,
  activeKiloSessionId: targetSession.session_id,
  activeSessionConfig: null,
  enabled: true,
  worktreeChats: chats,
  deletingSessionIds: [],
  api,
  onAccepted: jest.fn(),
};

function mount(overrides: Partial<Parameters<typeof useWorktreeReview>[0]> = {}) {
  const dom = installDom();
  const root = createRoot(dom.container);
  const props = { ...defaultProps, ...overrides };
  act(() => {
    root.render(
      createElement(Probe, {
        props,
      })
    );
  });
  return { dom, root, props };
}

beforeAll(async () => {
  ({ useWorktreeReview } = await import('./useWorktreeReview'));
});

describe('useWorktreeReview hydration', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    mockLoad.mockReset();
    mockSave.mockReset();
    mockClear.mockReset();
    mockParsePatchFiles.mockReset();
    mockParsePatchFiles.mockReturnValue([]);
    mockUseQueries.mockClear();
    mockUseQuery.mockClear();
    mockSessionsRefetch.mockClear();
    mockSavedRefetch.mockClear();
    mockQueryResultOverride = null;
    mockSavedDataUpdatedAt = Date.now();
    mockSessionRows = [targetSession];
    mockSnapshot = snapshot;
    mockFetchQuery = async () => ({ status: 'not_captured' });
    latest = undefined;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('mounts no saved-change observers when the draft has no sources', async () => {
    mockLoad.mockResolvedValue(null);
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    expect(lastSavedQueries()).toHaveLength(0);
  });

  it('gates the session list on active review state and keeps authoring available on mount', async () => {
    mockLoad.mockResolvedValue(null);
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    expect(lastQueryOptions()?.enabled).toBe(false);
    expect(latest?.destinations).toEqual([]);
    expect(latest?.disabledReason).toBeUndefined();

    act(() => latest?.setEditor({ anchor, text: 'First comment' }));
    expect(lastQueryOptions()?.enabled).toBe(true);
    expect(latest?.draft?.editor?.text).toBe('First comment');
  });

  it('reports no eligible destination only after the session list has loaded', async () => {
    mockSessionRows = [];
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    expect(lastQueryOptions()?.enabled).toBe(true);
    expect(latest?.destinations).toEqual([]);
    expect(latest?.disabledReason).toBe(
      'No eligible destination chat is available in this worktree.'
    );
  });

  it.each([
    ['cached empty result', { data: { cliSessions: [] }, isError: false }],
    ['cached error', { data: undefined, isError: true }],
  ])('does not block authoring from %s while gated off', async (_label, cached) => {
    mockLoad.mockResolvedValue(null);
    mockQueryResultOverride = cached as typeof mockQueryResultOverride;
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    expect(lastQueryOptions()?.enabled).toBe(false);
    expect(latest?.disabledReason).toBeUndefined();

    act(() => latest?.setEditor({ anchor, text: 'First comment' }));
    expect(lastQueryOptions()?.enabled).toBe(true);
    expect(latest?.draft?.editor?.text).toBe('First comment');
  });

  it('enables the session list when a comment is saved from an idle mount', async () => {
    mockLoad.mockResolvedValue(null);
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    act(() => latest?.setEditor({ anchor, text: 'Saved feedback' }));
    act(() => latest?.saveEditor());
    await flushAsyncWork();

    expect(lastQueryOptions()?.enabled).toBe(true);
    expect(latest?.destinations.map(destination => destination.sessionId)).toEqual([
      targetSession.session_id,
    ]);
  });

  it.each([
    ['legacy agent session id', 'agent_12345678-1234-4234-9234-123456789abc'],
    ['inaccessible workspace session id', 'workspace_inaccessible'],
  ])('does not query worktree changes for an inaccessible source (%s)', async (_label, source) => {
    const inaccessibleAnchor = {
      ...anchor,
      capture: { ...anchor.capture, sourceCloudAgentSessionId: source },
    };
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor: inaccessibleAnchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    expect(lastSavedQueries()).toHaveLength(0);
  });

  it('deduplicates accessible sibling sources onto one canonical worktree query', async () => {
    mockSessionRows = [targetSession, otherSession];
    const otherAnchor = {
      ...anchor,
      capture: {
        ...anchor.capture,
        sourceCloudAgentSessionId: otherSession.cloud_agent_session_id,
      },
    };
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [
        { id: 'saved', anchor, text: 'Saved feedback' },
        { id: 'sibling', anchor: otherAnchor, text: 'Sibling feedback' },
      ],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const mounted = mount({ worktreeChats: [...chats, otherChat] });
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    const queries = lastSavedQueries();
    expect(queries).toHaveLength(1);
    expect(queries[0]?.queryKey).toEqual([
      'worktree-changes',
      scope.userId,
      null,
      ['worktree', worktreeId],
    ]);
    expect(queries[0]?.enabled).toBe(true);
  });

  it('starts hydration for an eligible scope before Review is opened', async () => {
    const loading = deferred<PersistedWorktreeReviewDraft | null>();
    mockLoad.mockReturnValue(loading.promise);
    ({
      dom: { cleanup },
      root,
    } = mount());

    expect(mockLoad).toHaveBeenCalledWith(
      JSON.stringify([scope.userId, undefined, scope.workspaceScope])
    );
    expect(latest?.open).toBe(false);
    expect(latest?.disabledReason).toBe('Restoring saved review…');

    loading.resolve({
      version: 1,
      comments: [{ id: 'restored', anchor, text: 'Restored feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    await flushAsyncWork();

    expect(latest?.draft?.comments.map(comment => comment.text)).toEqual(['Restored feedback']);
    expect(latest?.disabledReason).toBeUndefined();
    act(() => latest?.setEditor({ anchor, text: 'New feedback' }));
    expect(latest?.draft?.editor?.text).toBe('New feedback');
  });

  it.each([
    ['empty database', null],
    ['load rejection', new Error('IndexedDB unavailable')],
  ] as const)('%s settles and leaves authoring enabled', async (_case, result) => {
    if (result instanceof Error) mockLoad.mockRejectedValue(result);
    else mockLoad.mockResolvedValue(null);
    ({
      dom: { cleanup },
      root,
    } = mount());
    await flushAsyncWork();

    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(latest?.open).toBe(false);
    expect(latest?.disabledReason).toBeUndefined();
    act(() => latest?.setEditor({ anchor, text: 'Authoring works' }));
    expect(latest?.draft?.editor?.text).toBe('Authoring works');
  });

  it('shows Review only after a comment is saved', async () => {
    mockLoad.mockResolvedValue(null);
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    expect(latest?.visible).toBe(false);
    act(() => latest?.setEditor({ anchor, text: 'Saved feedback' }));
    act(() => latest?.saveEditor());
    expect(latest?.draft?.comments).toHaveLength(1);
    expect(latest?.visible).toBe(true);
  });

  it('closes an open Review when its last comment is removed', async () => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    act(() => latest?.setOpen(true));
    expect(latest?.open).toBe(true);

    act(() => {
      latest?.removeComment('saved');
    });

    expect(latest?.open).toBe(false);
    expect(latest?.visible).toBe(false);
  });

  it.each([
    ['missing destination', null, 'ses_target'],
    ['obsolete destination', 'ses_obsolete', 'ses_target'],
  ] as const)('%s is handled when the review dialog opens', async (_case, current, expected) => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: current,
      allowOlderCapture: false,
    });
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    act(() => latest?.setOpen(true));
    await flushAsyncWork();

    expect(latest?.draft?.destinationKiloSessionId).toBe(expected);
  });

  it('keeps a valid non-active destination when the review dialog opens', async () => {
    mockSessionRows = [targetSession, otherSession];
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: otherSession.session_id,
      allowOlderCapture: false,
    });
    const mounted = mount({ worktreeChats: [...chats, otherChat] });
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    expect(latest?.destinations.map(destination => destination.sessionId)).toEqual([
      targetSession.session_id,
      otherSession.session_id,
    ]);
    expect(latest?.destinations.map(destination => destination.cloudAgentSessionId)).toEqual([
      targetSession.cloud_agent_session_id,
      otherSession.cloud_agent_session_id,
    ]);
    act(() => latest?.setOpen(true));
    await flushAsyncWork();

    expect(latest?.draft?.destinationKiloSessionId).toBe(otherSession.session_id);
  });

  it('does not retarget an unknown delivery even when its destination is obsolete', async () => {
    const reviewSubmission = {
      destinationKiloSessionId:
        targetSession.session_id as WorktreeReviewSubmission['destinationKiloSessionId'],
      destinationCloudAgentSessionId: targetSession.cloud_agent_session_id as NonNullable<
        WorktreeReviewSubmission['destinationCloudAgentSessionId']
      >,
      expectedWorktreeId: worktreeId,
      messageId: 'message-review',
      payload: {
        type: 'prompt' as const,
        prompt: 'Review feedback',
        mode: 'code',
        model: 'model-a',
      },
    } satisfies WorktreeReviewSubmission;
    const unknownApi: WorktreeReviewSendApi = {
      prepareReviewSubmission: async () => reviewSubmission,
      submitReview: async () => ({ status: 'unknown', error: 'Delivery is unknown' }),
    };
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const mounted = mount({ api: unknownApi });
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();
    act(() => latest?.setOpen(true));
    await flushAsyncWork();

    await act(async () => {
      await latest?.send();
    });
    expect(latest?.draft?.delivery.phase).toBe('unknown');

    mockSessionRows = [otherSession];
    act(() => {
      mounted.root.render(
        createElement(Probe, {
          props: { ...defaultProps, api: unknownApi, worktreeChats: [otherChat] },
        })
      );
    });
    await flushAsyncWork();

    expect(latest?.destinations.map(destination => destination.sessionId)).toEqual(['ses_other']);
    expect(latest?.draft?.destinationKiloSessionId).toBe(targetSession.session_id);
  });

  it('does not send a subset when a comment cannot rebase onto the current capture', async () => {
    const prepareReviewSubmission = jest.fn(async (): Promise<WorktreeReviewSubmission> => {
      throw new Error('must not prepare a partial review');
    });
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const originalRevision = snapshot.revision;
    const originalFiles = snapshot.files;
    snapshot.revision = 99;
    snapshot.files = [{ path: 'src/example.ts', revision: 99 }];
    try {
      const mounted = mount({
        api: {
          prepareReviewSubmission,
          submitReview: async () => ({ status: 'rejected', error: 'must not submit' }),
        },
      });
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      await act(async () => {
        await latest?.send();
      });
      expect(prepareReviewSubmission).not.toHaveBeenCalled();
      expect(latest?.draft?.delivery.phase).toBe('idle');
      expect(latest?.draft?.comments).toHaveLength(1);
      expect(latest?.draft?.error).toMatch(/could not be applied to the current saved capture/);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
    }
  });

  it('forwards the scoped review entry revision, not the first same-path entry or global revision', async () => {
    const scopedAnchor = {
      ...anchor,
      capture: { ...anchor.capture, scope: 'against-base-branch' as const },
    };
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'scoped', anchor: scopedAnchor, text: 'Scoped feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const originalFiles = snapshot.files;
    snapshot.files = [
      { path: anchor.path, revision: 70, scope: 'uncommitted' },
      { path: anchor.path, revision: 7, scope: 'against-base-branch' },
    ];
    mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions.mockClear();
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();
      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledWith({
        cloudAgentSessionId: 'workspace_target',
        path: anchor.path,
        scope: 'against-base-branch',
        expectedRevision: 7,
      });
      expect(latest?.draft?.comments[0].anchor.capture.scope).toBe('against-base-branch');
    } finally {
      snapshot.files = originalFiles;
    }
  });

  it('exposes disappeared scoped comments for individual discard without rebasing into a same-path layer', async () => {
    const prepareReviewSubmission = jest.fn<WorktreeReviewSendApi['prepareReviewSubmission']>(
      async input => ({
        destinationKiloSessionId:
          targetSession.session_id as WorktreeReviewSubmission['destinationKiloSessionId'],
        destinationCloudAgentSessionId:
          targetSession.cloud_agent_session_id as WorktreeReviewSubmission['destinationCloudAgentSessionId'],
        expectedWorktreeId: worktreeId,
        messageId: 'message-scoped-review',
        payload: { type: 'prompt', prompt: input.prompt, mode: 'code', model: 'model-a' },
      })
    );
    const submitReview = jest.fn<WorktreeReviewSendApi['submitReview']>(async () => ({
      status: 'accepted',
      delivery: 'sent',
    }));
    const scopedAnchor = {
      ...anchor,
      capture: { ...anchor.capture, scope: 'against-base-branch' as const },
    };
    const otherAnchor = {
      ...anchor,
      capture: { ...anchor.capture, scope: 'uncommitted' as const },
    };
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [
        { id: 'gone', anchor: scopedAnchor, text: 'Committed feedback' },
        { id: 'kept', anchor: otherAnchor, text: 'Uncommitted feedback' },
      ],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const originalFiles = snapshot.files;
    snapshot.files = [{ path: anchor.path, revision: 3, scope: 'uncommitted' }];
    mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions.mockClear();
    try {
      const mounted = mount({ api: { prepareReviewSubmission, submitReview } });
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();
      expect(latest?.unappliedCommentIds).toEqual(new Set(['gone']));
      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).not.toHaveBeenCalled();
      expect(latest?.draft?.comments[0].anchor).toEqual(scopedAnchor);
      await act(async () => {
        await latest?.send();
      });
      expect(prepareReviewSubmission).not.toHaveBeenCalled();
      expect(latest?.draft?.error).toMatch(/could not be applied/);
      act(() => {
        latest?.removeComment('gone');
      });
      expect(latest?.draft?.comments.map(comment => comment.id)).toEqual(['kept']);
      expect(latest?.unappliedCommentIds.size).toBe(0);
      await act(async () => {
        await latest?.send();
      });
      expect(prepareReviewSubmission).toHaveBeenCalledTimes(1);
      expect(prepareReviewSubmission.mock.calls[0][0].prompt).toContain('Uncommitted feedback');
      expect(prepareReviewSubmission.mock.calls[0][0].prompt).not.toContain('Committed feedback');
      expect(submitReview).toHaveBeenCalledTimes(1);
      expect(latest?.draft?.comments).toEqual([]);
    } finally {
      snapshot.files = originalFiles;
    }
  });

  it('does not offer scoped discard for truncated summaries and clears absence when the entry returns', async () => {
    const scopedAnchor = {
      ...anchor,
      capture: { ...anchor.capture, scope: 'against-base-branch' as const },
    };
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'scoped', anchor: scopedAnchor, text: 'Scoped feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const originalFiles = snapshot.files;
    const originalTruncated = snapshot.truncated;
    snapshot.files = [];
    snapshot.truncated = true;
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      expect(latest?.unappliedCommentIds.size).toBe(0);
      snapshot.truncated = false;
      act(() => mounted.root.render(createElement(Probe, { props: mounted.props })));
      expect(latest?.unappliedCommentIds).toEqual(new Set(['scoped']));
      snapshot.files = [{ path: anchor.path, revision: 3, scope: 'against-base-branch' }];
      act(() => mounted.root.render(createElement(Probe, { props: mounted.props })));
      expect(latest?.unappliedCommentIds.size).toBe(0);
      expect(latest?.draft?.comments[0].anchor.capture.scope).toBe('against-base-branch');
    } finally {
      snapshot.files = originalFiles;
      snapshot.truncated = originalTruncated;
    }
  });

  it('keeps a stale comment unlabeled while the current file cannot be verified', async () => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const originalRevision = snapshot.revision;
    const originalFiles = snapshot.files;
    snapshot.revision = 99;
    snapshot.files = [{ path: 'src/example.ts', revision: 99 }];
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();

      expect(latest?.unappliedCommentIds.size).toBe(0);
      expect(latest?.draft?.comments?.map(comment => comment.id)).toEqual(['saved']);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
    }
  });

  it('batches stale verification for comments on the same source and file while review is open', async () => {
    const sameFileComments = ['one', 'two'].map(id => ({
      id,
      anchor: {
        ...anchor,
        capture: { ...anchor.capture, revision: 3 },
      },
      text: `Feedback ${id}`,
    }));
    mockLoad.mockResolvedValue({
      version: 1,
      comments: sameFileComments,
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    let fetches = 0;
    mockFetchQuery = async () => {
      fetches += 1;
      return { status: 'not_captured' };
    };
    const originalRevision = snapshot.revision;
    const originalFiles = snapshot.files;
    snapshot.revision = 99;
    snapshot.files = [{ path: 'src/example.ts', revision: 99 }];
    jest.useFakeTimers();
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();

      expect(fetches).toBe(1);
      expect(latest?.draft?.comments).toHaveLength(2);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(fetches).toBe(2);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(fetches).toBe(3);
      expect(latest?.unappliedCommentIds.size).toBe(0);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
      jest.useRealTimers();
    }
  });

  it('bounds concurrent stale file verification fetches across files while review is open', async () => {
    const comments = Array.from({ length: 9 }, (_, index) => {
      const path = `src/p${index}.ts`;
      return {
        id: `c${index}`,
        anchor: {
          ...anchor,
          path,
        },
        text: `Feedback ${index}`,
      };
    });
    const originalFiles = snapshot.files;
    const originalRevision = snapshot.revision;
    snapshot.revision = 99;
    snapshot.files = comments.map((_comment, index) => ({
      path: `src/p${index}.ts`,
      revision: 99,
    }));
    mockLoad.mockResolvedValue({
      version: 1,
      comments,
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const deferreds: Array<ReturnType<typeof deferred<unknown>>> = [];
    let activeFetches = 0;
    let maxActiveFetches = 0;
    mockFetchQuery = () => {
      activeFetches += 1;
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      const pending = deferred<unknown>();
      deferreds.push(pending);
      return pending.promise.finally(() => {
        activeFetches -= 1;
      });
    };
    jest.useFakeTimers();
    try {
      mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions.mockClear();
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(6);
      expect(deferreds).toHaveLength(6);
      expect(activeFetches).toBe(6);

      for (let round = 0; round < 2 && deferreds.length > 0; round += 1) {
        const batch = deferreds.splice(0);
        for (const pending of batch) pending.resolve({ status: 'not_captured' });
        await flushAsyncWork();
        await flushAsyncWork();
      }

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(9);
      expect(maxActiveFetches).toBe(6);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
      jest.useRealTimers();
    }
  });

  it('cancels queued verifications on cleanup and shares the fetch limit across review reopen', async () => {
    const comments = Array.from({ length: 9 }, (_, index) => {
      const path = `src/q${index}.ts`;
      return {
        id: `q${index}`,
        anchor: {
          ...anchor,
          path,
        },
        text: `Feedback ${index}`,
      };
    });
    const originalFiles = snapshot.files;
    const originalRevision = snapshot.revision;
    snapshot.revision = 99;
    snapshot.files = comments.map((_comment, index) => ({
      path: `src/q${index}.ts`,
      revision: 99,
    }));
    mockLoad.mockResolvedValue({
      version: 1,
      comments,
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const deferreds: Array<ReturnType<typeof deferred<unknown>>> = [];
    let activeFetches = 0;
    let maxActiveFetches = 0;
    mockFetchQuery = () => {
      activeFetches += 1;
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      const pending = deferred<unknown>();
      deferreds.push(pending);
      return pending.promise.finally(() => {
        activeFetches -= 1;
      });
    };
    jest.useFakeTimers();
    try {
      mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions.mockClear();
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(6);
      expect(deferreds).toHaveLength(6);

      act(() => latest?.setOpen(false));
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(6);
      expect(deferreds).toHaveLength(6);

      const initialBatch = deferreds.splice(0);
      for (const pending of initialBatch) pending.resolve({ status: 'not_captured' });
      await flushAsyncWork();
      await flushAsyncWork();

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(12);
      expect(deferreds).toHaveLength(6);

      const secondBatch = deferreds.splice(0);
      for (const pending of secondBatch) pending.resolve({ status: 'not_captured' });
      await flushAsyncWork();
      await flushAsyncWork();

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(15);
      const finalBatch = deferreds.splice(0);
      for (const pending of finalBatch) pending.resolve({ status: 'not_captured' });
      await flushAsyncWork();
      await flushAsyncWork();

      expect(maxActiveFetches).toBe(6);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
      jest.useRealTimers();
    }
  });

  it('retries an unverified stale comment without refetching on an unrelated render', async () => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    let fetches = 0;
    mockFetchQuery = async () => {
      fetches += 1;
      throw new Error('temporary');
    };
    const originalRevision = snapshot.revision;
    const originalFiles = snapshot.files;
    snapshot.revision = 99;
    snapshot.files = [{ path: 'src/example.ts', revision: 99 }];
    jest.useFakeTimers();
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();

      expect(fetches).toBe(1);
      act(() => {
        root?.render(createElement(Probe, { props: mounted.props }));
      });
      await flushAsyncWork();
      expect(fetches).toBe(1);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(fetches).toBe(2);
      expect(latest?.unappliedCommentIds.size).toBe(0);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
      expect(fetches).toBe(3);
      act(() => {
        root?.render(createElement(Probe, { props: mounted.props }));
      });
      await flushAsyncWork();
      expect(fetches).toBe(3);
      expect(latest?.unappliedCommentIds.size).toBe(0);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
      jest.useRealTimers();
    }
  });

  it('keeps a restarted verification when the snapshot changes during backoff', async () => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    let fetches = 0;
    mockFetchQuery = async () => {
      fetches += 1;
      throw new Error('temporary');
    };
    const originalRevision = snapshot.revision;
    const originalFiles = snapshot.files;
    snapshot.revision = 99;
    snapshot.files = [{ path: 'src/example.ts', revision: 99 }];
    jest.useFakeTimers();
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();
      expect(fetches).toBe(1);

      snapshot.files = [
        { path: 'src/example.ts', revision: 99 },
        { path: 'src/other.ts', revision: 99 },
      ];
      act(() => {
        root?.render(createElement(Probe, { props: mounted.props }));
      });
      await flushAsyncWork();
      expect(fetches).toBe(2);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(fetches).toBe(3);
      expect(latest?.unappliedCommentIds.size).toBe(0);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
      jest.useRealTimers();
    }
  });

  it('clears a stale unapplied indicator while re-verification is pending after snapshot revalidation', async () => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const patch =
      [
        'diff --git a/src/example.ts b/src/example.ts',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/src/example.ts',
        '@@ -0,0 +1,1 @@',
        '+const value = 1;',
      ].join('\n') + '\n';
    mockParsePatchFiles.mockReturnValue([
      {
        patchMetadata: undefined,
        files: [
          {
            type: 'new',
            name: 'src/example.ts',
            prevName: undefined,
            hunks: [
              {
                additionStart: 1,
                additionCount: 1,
                additionLineIndex: 0,
                deletionStart: 0,
                deletionCount: 0,
                deletionLineIndex: 0,
                unifiedLineCount: 1,
                hunkContent: [{ type: 'addition' }],
                noEOFCRAdditions: false,
                noEOFCRDeletions: false,
              },
            ],
            additionLines: ['const value = 1;'],
            deletionLines: [],
          },
        ],
      },
    ]);
    const fileResult = (revision: number) => ({
      status: 'available',
      file: {
        schemaVersion: 1,
        revision,
        path: 'src/example.ts',
        diff: { status: 'available', patch },
        content: { status: 'available', source: 'current', text: 'const value = 1;\n' },
      },
    });
    const originalRevision = snapshot.revision;
    const originalFiles = snapshot.files;
    const staleRevision = 99;
    snapshot.revision = staleRevision;
    snapshot.files = [{ path: 'src/example.ts', revision: staleRevision }];
    mockFetchQuery = async () => fileResult(staleRevision);
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();
      await flushAsyncWork();
      expect(latest?.unappliedCommentIds).toEqual(new Set(['saved']));

      const pending = deferred<unknown>();
      mockFetchQuery = () => pending.promise;
      snapshot.revision = staleRevision + 1;
      snapshot.files = [{ path: 'src/example.ts', revision: staleRevision + 1 }];
      act(() => mounted.root.render(createElement(Probe, { props: mounted.props })));
      await flushAsyncWork();
      expect(latest?.unappliedCommentIds.size).toBe(0);

      snapshot.revision = staleRevision;
      snapshot.files = [{ path: 'src/example.ts', revision: staleRevision }];
      act(() => mounted.root.render(createElement(Probe, { props: mounted.props })));
      await flushAsyncWork();
      expect(latest?.unappliedCommentIds.size).toBe(0);

      await act(async () => {
        pending.resolve(fileResult(staleRevision));
        await pending.promise;
      });
      await flushAsyncWork();
      await flushAsyncWork();
      expect(latest?.unappliedCommentIds).toEqual(new Set(['saved']));
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
    }
  });

  it('retries a failed capture after Review is reopened and not while it is closed', async () => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    let fetches = 0;
    mockFetchQuery = async () => {
      fetches += 1;
      return { status: 'not_captured' };
    };
    const originalRevision = snapshot.revision;
    const originalFiles = snapshot.files;
    snapshot.revision = 99;
    snapshot.files = [{ path: 'src/example.ts', revision: 99 }];
    jest.useFakeTimers();
    try {
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      act(() => latest?.setOpen(true));
      await flushAsyncWork();
      expect(fetches).toBe(1);

      act(() => latest?.setOpen(false));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(4_000);
      });
      expect(fetches).toBe(1);

      act(() => latest?.setOpen(true));
      await flushAsyncWork();
      expect(fetches).toBe(2);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
      jest.useRealTimers();
    }
  });

  it('deduplicates stale file fetches, bounds concurrency, and does not send a partial review', async () => {
    const fileComment = (id: string, path: string, scope?: WorktreeFileQuery['scope']) => ({
      id,
      anchor: {
        ...anchor,
        path,
        capture: {
          ...anchor.capture,
          revision: 3,
          ...(scope === undefined ? {} : { scope }),
        },
      },
      text: `Feedback ${id}`,
    });
    const comments = [
      fileComment('c1', 'src/p1.ts'),
      fileComment('c2', 'src/p1.ts'),
      fileComment('c3', 'src/p1.ts', 'uncommitted'),
      ...Array.from({ length: 7 }, (_, index) =>
        fileComment(`c${index + 4}`, `src/p${index + 2}.ts`)
      ),
    ];
    const originalFiles = snapshot.files;
    const originalRevision = snapshot.revision;
    snapshot.revision = 99;
    snapshot.files = [
      { path: 'src/p1.ts', revision: 99 },
      { path: 'src/p1.ts', revision: 99, scope: 'uncommitted' },
      ...Array.from({ length: 7 }, (_, index) => ({
        path: `src/p${index + 2}.ts`,
        revision: 99,
      })),
    ];
    mockLoad.mockResolvedValue({
      version: 1,
      comments,
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const prepareReviewSubmission = jest.fn(async () => {
      throw new Error('must not prepare a partial review');
    });
    const deferreds: Array<ReturnType<typeof deferred<unknown>>> = [];
    let activeFetches = 0;
    let maxActiveFetches = 0;
    mockFetchQuery = () => {
      activeFetches += 1;
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
      const pending = deferred<unknown>();
      deferreds.push(pending);
      return pending.promise.finally(() => {
        activeFetches -= 1;
      });
    };
    mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions.mockClear();
    const mounted = mount({
      api: {
        prepareReviewSubmission,
        submitReview: async () => ({ status: 'rejected', error: 'must not submit' }),
      },
    });
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    try {
      await flushAsyncWork();
      let sendPromise: Promise<void> | undefined;
      act(() => {
        sendPromise = latest?.send();
      });
      await flushAsyncWork();
      await flushAsyncWork();

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(6);
      expect(deferreds).toHaveLength(6);
      expect(activeFetches).toBe(6);

      for (let round = 0; round < 3 && deferreds.length > 0; round += 1) {
        const batch = deferreds.splice(0);
        for (const pending of batch) pending.resolve({ status: 'not_captured' });
        await flushAsyncWork();
      }
      await act(async () => {
        await sendPromise;
      });

      expect(mockTrpc.cloudAgentNext.getWorktreeFile.queryOptions).toHaveBeenCalledTimes(9);
      expect(maxActiveFetches).toBe(6);
      expect(prepareReviewSubmission).not.toHaveBeenCalled();
      expect(latest?.draft?.delivery.phase).toBe('idle');
      expect(latest?.draft?.error).toMatch(/could not be applied to the current saved capture/);
    } finally {
      snapshot.revision = originalRevision;
      snapshot.files = originalFiles;
    }
  });

  it('indexes snapshot files once per snapshot change and reacts to snapshot fields', async () => {
    let fileReads = 0;
    const countingFile = (path: string, revision: number) => {
      const entry: { path: string; revision: number; scope?: WorktreeFileQuery['scope'] } = {
        path,
        revision,
      };
      Object.defineProperties(entry, {
        path: {
          enumerable: true,
          get() {
            fileReads += 1;
            return path;
          },
        },
        revision: {
          enumerable: true,
          get() {
            fileReads += 1;
            return revision;
          },
        },
      });
      return entry;
    };
    const countingSnapshot = {
      ...snapshot,
      files: [
        countingFile('src/example.ts', 3),
        ...Array.from({ length: 20 }, (_, index) => countingFile(`src/other-${index}.ts`, 3)),
      ],
    };
    const countingAnchor = {
      ...anchor,
      capture: {
        ...anchor.capture,
        comparison: countingSnapshot.comparison,
        capturedAt: countingSnapshot.capturedAt,
        revision: countingSnapshot.revision,
      },
    };
    mockSnapshot = countingSnapshot;
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [
        { id: 'one', anchor: countingAnchor, text: 'First feedback' },
        { id: 'two', anchor: countingAnchor, text: 'Second feedback' },
      ],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const mounted = mount();
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    const readsAfterMount = fileReads;
    expect(readsAfterMount).toBeGreaterThan(0);

    act(() => {
      mounted.root.render(
        createElement(Probe, {
          props: { ...mounted.props, worktreeChats: [...chats] },
        })
      );
    });
    await flushAsyncWork();
    expect(fileReads).toBe(readsAfterMount);

    countingSnapshot.files = [...countingSnapshot.files, countingFile('src/added.ts', 3)];
    act(() => {
      mounted.root.render(
        createElement(Probe, {
          props: { ...mounted.props, worktreeChats: [...chats] },
        })
      );
    });
    await flushAsyncWork();
    expect(fileReads).toBeGreaterThan(readsAfterMount);
  });

  it('bounds session-list freshness and refreshes stale captures at open time and on send', async () => {
    mockLoad.mockResolvedValue({
      version: 1,
      comments: [{ id: 'saved', anchor, text: 'Saved feedback' }],
      editor: null,
      overall: '',
      destinationKiloSessionId: targetSession.session_id,
      allowOlderCapture: false,
    });
    const prepareReviewSubmission = jest.fn<WorktreeReviewSendApi['prepareReviewSubmission']>(
      async input => ({
        destinationKiloSessionId:
          targetSession.session_id as WorktreeReviewSubmission['destinationKiloSessionId'],
        destinationCloudAgentSessionId:
          targetSession.cloud_agent_session_id as WorktreeReviewSubmission['destinationCloudAgentSessionId'],
        expectedWorktreeId: worktreeId,
        messageId: 'message-review',
        payload: { type: 'prompt', prompt: input.prompt, mode: 'code', model: 'model-a' },
      })
    );
    const submitReview = jest.fn<WorktreeReviewSendApi['submitReview']>(async () => ({
      status: 'accepted',
      delivery: 'sent',
    }));
    const mounted = mount({ api: { prepareReviewSubmission, submitReview } });
    ({ cleanup } = mounted.dom);
    root = mounted.root;
    await flushAsyncWork();

    const options = mockUseQuery.mock.calls[mockUseQuery.mock.calls.length - 1]?.[0] as
      | { staleTime?: number; refetchOnWindowFocus?: boolean; refetchOnReconnect?: boolean }
      | undefined;
    expect(options?.staleTime).toBe(30_000);
    expect(options?.refetchOnWindowFocus).toBe(false);
    expect(options?.refetchOnReconnect).toBe(false);

    const savedQuery = lastSavedQueries()[0] as
      | {
          staleTime?: number;
          refetchOnMount?: unknown;
          refetchOnWindowFocus?: unknown;
          refetchOnReconnect?: unknown;
        }
      | undefined;
    expect(savedQuery?.staleTime).toBe(5_000);
    expect(savedQuery?.refetchOnMount).toBe(true);
    expect(savedQuery?.refetchOnWindowFocus).toBe(false);
    expect(savedQuery?.refetchOnReconnect).toBe(false);

    mockSessionsRefetch.mockClear();
    mockSavedRefetch.mockClear();
    act(() => latest?.setOpen(true));
    expect(mockSessionsRefetch).toHaveBeenCalledTimes(1);
    expect(mockSavedRefetch).not.toHaveBeenCalled();

    const openSavedQuery = lastSavedQueries()[0] as
      | { refetchOnWindowFocus?: unknown; refetchOnReconnect?: unknown }
      | undefined;
    expect(openSavedQuery?.refetchOnWindowFocus).toBe(true);
    expect(openSavedQuery?.refetchOnReconnect).toBe(true);

    act(() => latest?.setOpen(false));
    mockSessionsRefetch.mockClear();
    mockSavedRefetch.mockClear();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(mockSavedDataUpdatedAt + 5_000);
    try {
      act(() => latest?.setOpen(true));
    } finally {
      nowSpy.mockRestore();
    }
    expect(mockSessionsRefetch).toHaveBeenCalledTimes(1);
    expect(mockSavedRefetch).toHaveBeenCalledTimes(1);

    mockSessionsRefetch.mockClear();
    mockSavedRefetch.mockClear();
    await act(async () => {
      await latest?.send();
    });
    expect(mockSessionsRefetch).toHaveBeenCalledTimes(1);
    expect(mockSavedRefetch).toHaveBeenCalledTimes(1);
    expect(prepareReviewSubmission).toHaveBeenCalledTimes(1);
  });

  it('flushes pending debounced review persistence on visibilitychange, pagehide, and unmount', async () => {
    jest.useFakeTimers();
    try {
      mockLoad.mockResolvedValue(null);
      const mounted = mount();
      ({ cleanup } = mounted.dom);
      root = mounted.root;
      await flushAsyncWork();
      mockSave.mockClear();

      act(() => {
        latest?.setOverall('visibility flush');
      });
      expect(mockSave).not.toHaveBeenCalled();
      act(() => {
        Object.defineProperty(globalThis.document, 'visibilityState', {
          configurable: true,
          value: 'hidden',
        });
        globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
      });
      expect(mockSave).toHaveBeenCalledTimes(1);
      expect(mockSave.mock.calls[0]?.[1]).toMatchObject({ overall: 'visibility flush' });

      act(() => {
        latest?.setOverall('pagehide flush');
      });
      expect(mockSave).toHaveBeenCalledTimes(1);
      act(() => {
        globalThis.window.dispatchEvent(new globalThis.Event('pagehide'));
      });
      expect(mockSave).toHaveBeenCalledTimes(2);
      expect(mockSave.mock.calls[1]?.[1]).toMatchObject({ overall: 'pagehide flush' });

      act(() => {
        latest?.setEditor({ anchor, text: 'unmount flush' });
      });
      expect(mockSave).toHaveBeenCalledTimes(2);
      act(() => {
        root?.unmount();
        root = undefined;
      });
      expect(mockSave).toHaveBeenCalledTimes(3);
      expect(mockSave.mock.calls[2]?.[1]).toMatchObject({
        editor: { anchor, text: 'unmount flush' },
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
