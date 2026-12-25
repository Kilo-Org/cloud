import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { parseHTML } from 'linkedom';
import {
  getSessionActivityRefetchInterval,
  getStandaloneSessionRefetchInterval,
  nextPrLinkVerification,
  PR_LINK_ATTEMPT_HISTORY_LIMIT,
  recordPrLinkVerificationAttempt,
  shouldRetryPrLinkVerification,
  useStandaloneSessions,
  type SidebarSearchInput,
} from './useStandaloneSessions';

const mockVerifyPrLink = jest.fn();
const mockListSessions = jest.fn();
const mockSearchSessions = jest.fn();
function mockQueryProcedure(name: string, queryFn: jest.Mock) {
  const queryKey = (input: unknown) => [['cliSessionsV2', name], { input, type: 'query' }];
  return {
    queryKey,
    queryOptions: (input: unknown) => ({
      queryKey: queryKey(input),
      queryFn: () => queryFn(input),
    }),
  };
}
const mockTrpc = {
  cliSessionsV2: {
    list: mockQueryProcedure('list', mockListSessions),
    search: mockQueryProcedure('search', mockSearchSessions),
    refreshAssociatedPullRequest: {
      mutationOptions: () => ({ mutationFn: mockVerifyPrLink }),
    },
  },
};
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

describe('standalone polling', () => {
  const now = Date.parse('2026-11-10T12:00:00Z');
  const idle = {
    status: 'idle',
    updated_at: new Date(now).toISOString(),
    latest_run_status: 'completed',
  };
  it('reconciles idle standalone titles every 30 seconds but does not poll an empty list', () => {
    expect(getStandaloneSessionRefetchInterval([idle])).toBe(30_000);
    expect(getStandaloneSessionRefetchInterval([])).toBe(false);
  });
  it.each(['busy', 'retry'])('reconciles stale %s rows at the same interval', status => {
    expect(getStandaloneSessionRefetchInterval([{ ...idle, status }])).toBe(30_000);
  });
  it.each(['queued', 'accepted'])(
    'polls a %s run without treating a cloud-agent ID as activity',
    latest_run_status => {
      expect(getStandaloneSessionRefetchInterval([{ ...idle, latest_run_status }])).toBe(30_000);
    }
  );
  it('polls pending PR information quickly', () => {
    expect(
      getStandaloneSessionRefetchInterval([
        { ...idle, associatedPr: { reviewDecisionPending: true } },
      ])
    ).toBe(5_000);
  });
  it.each(['busy', 'retry'])(
    'uses status_updated_at before updated_at for %s staleness',
    status => {
      const staleStatus = new Date(now - 3 * 60 * 60_000).toISOString();
      const freshUpdated = new Date(now).toISOString();
      const freshStatus = new Date(now).toISOString();
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: staleStatus, updated_at: freshUpdated }],
          now
        )
      ).toBe(false);
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: freshStatus, updated_at: staleStatus }],
          now
        )
      ).toBe(30_000);
      // Falls back to updated_at when no status timestamp was recorded.
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: null, updated_at: staleStatus }],
          now
        )
      ).toBe(false);
    }
  );
  it('keeps open runs polling on updated_at even when status_updated_at is stale', () => {
    const stale = new Date(now - 3 * 60 * 60_000).toISOString();
    const fresh = new Date(now).toISOString();
    expect(
      getSessionActivityRefetchInterval(
        [
          {
            ...idle,
            status: 'idle',
            status_updated_at: stale,
            updated_at: fresh,
            latest_run_status: 'queued',
          },
        ],
        now
      )
    ).toBe(30_000);
    expect(
      getSessionActivityRefetchInterval(
        [{ ...idle, updated_at: stale, latest_run_status: 'accepted' }],
        now
      )
    ).toBe(false);
  });
});

const VERIFICATION_TIME = '2026-11-10T12:00:00.000Z';
const VERIFICATION_LIST_INPUT = {
  updatedSince: VERIFICATION_TIME,
  limit: 200,
  orderBy: 'activity' as const,
  organizationId: null,
  createdOnPlatform: undefined,
  gitUrl: undefined,
  fetchReviewDecision: true,
  standaloneOnly: true,
};
const VERIFICATION_SEARCH_INPUT: SidebarSearchInput = {
  search_string: '',
  organizationId: null,
};

function verificationRow(
  sessionId: string,
  verificationKey: string,
  worktreeId: string | null = null
) {
  return {
    session_id: sessionId,
    title: sessionId,
    git_url: null,
    git_branch: null,
    cloud_agent_session_id: null,
    cloud_agent_worktree_id: worktreeId,
    created_on_platform: 'cloud-agent',
    created_at: VERIFICATION_TIME,
    updated_at: VERIFICATION_TIME,
    last_activity_at: null,
    last_mode: null,
    last_model: null,
    version: 1,
    organization_id: null,
    status: 'idle',
    status_updated_at: VERIFICATION_TIME,
    parent_session_id: null,
    associatedPr: null,
    prLinkVerificationKey: verificationKey,
  };
}

type PendingMutation = {
  resolve: (value: { associatedPr: { url: string } | null }) => void;
  reject: (error: unknown) => void;
};

async function mountStandalone(
  client: QueryClient,
  onPrChanged: jest.Mock
): Promise<() => Promise<void>> {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const node = window.document.getElementById('root');
  if (!node) throw new Error('Missing test root');
  const root = createRoot(node);
  function Probe() {
    useStandaloneSessions({
      listInput: VERIFICATION_LIST_INPUT,
      searchInput: VERIFICATION_SEARCH_INPUT,
      isSearchActive: false,
      onPrChanged,
    });
    return null;
  }
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(Probe)));
  });
  let unmounted = false;
  return async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => {
      root.unmount();
    });
    Object.assign(globalThis, previous);
  };
}

async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await settle();
  }
  throw new Error('Timed out waiting for condition');
}

function createClient(rows: ReturnType<typeof verificationRow>[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  client.setQueryData(mockTrpc.cliSessionsV2.list.queryKey(VERIFICATION_LIST_INPUT), {
    cliSessions: rows,
  });
  return client;
}

describe('PR verification', () => {
  it('bounds remembered verification attempts and keeps the newest evidence', () => {
    const attempts = new Map<string, string>();
    for (let index = 0; index <= PR_LINK_ATTEMPT_HISTORY_LIMIT; index++)
      recordPrLinkVerificationAttempt(attempts, `ses_${index}`, 'old');
    expect(attempts.size).toBe(PR_LINK_ATTEMPT_HISTORY_LIMIT);
    expect(attempts.has('ses_0')).toBe(false);
    recordPrLinkVerificationAttempt(attempts, 'ses_1', 'new');
    expect(attempts.get('ses_1')).toBe('new');
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'new' }], attempts)
    ).toBeUndefined();
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'changed' }], attempts)
        ?.session_id
    ).toBe('ses_1');
  });
  it('retries transport failures only once', () => {
    const error = TRPCClientError.from(new TypeError('Failed to fetch'));
    expect(shouldRetryPrLinkVerification(0, error)).toBe(true);
    expect(shouldRetryPrLinkVerification(1, error)).toBe(false);
    expect(shouldRetryPrLinkVerification(0, new Error('Unknown failure'))).toBe(false);
  });
});

describe('PR verification coalescing', () => {
  beforeEach(() => {
    mockVerifyPrLink.mockReset();
    mockListSessions.mockReset();
    mockSearchSessions.mockReset();
  });

  it('notifies once when a serial pass mixes PR changes, null results and errors', async () => {
    const client = createClient([
      verificationRow('ses_1', 'key_1'),
      verificationRow('ses_2', 'key_2'),
      verificationRow('ses_3', 'key_3'),
    ]);
    const pending: PendingMutation[] = [];
    mockVerifyPrLink.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    const onPrChanged = jest.fn();
    const unmount = await mountStandalone(client, onPrChanged);
    try {
      await waitFor(() => pending.length === 1);
      expect(mockVerifyPrLink.mock.calls[0]?.[0]).toEqual({ sessionId: 'ses_1' });
      await act(async () => {
        pending[0]!.resolve({ associatedPr: { url: 'https://example.com/pr/1' } });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => pending.length === 2);
      expect(onPrChanged).not.toHaveBeenCalled();
      await act(async () => {
        pending[1]!.resolve({ associatedPr: null });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => pending.length === 3);
      expect(onPrChanged).not.toHaveBeenCalled();
      await act(async () => {
        pending[2]!.reject(new Error('Verification failed'));
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => onPrChanged.mock.calls.length === 1);
      await settle();
      expect(onPrChanged).toHaveBeenCalledTimes(1);
      expect(onPrChanged).toHaveBeenCalledWith({ hasWorkspace: false });
    } finally {
      await unmount();
      client.clear();
    }
  });

  it('does not notify when every verification has no PR or errors', async () => {
    const client = createClient([
      verificationRow('ses_1', 'key_1'),
      verificationRow('ses_2', 'key_2'),
    ]);
    const pending: PendingMutation[] = [];
    mockVerifyPrLink.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    const onPrChanged = jest.fn();
    const unmount = await mountStandalone(client, onPrChanged);
    try {
      await waitFor(() => pending.length === 1);
      await act(async () => {
        pending[0]!.resolve({ associatedPr: null });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => pending.length === 2);
      await act(async () => {
        pending[1]!.reject(new Error('Verification failed'));
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await settle();
      expect(onPrChanged).not.toHaveBeenCalled();
    } finally {
      await unmount();
      client.clear();
    }
  });

  it('does not report workspace participation when only a standalone session changed PR', async () => {
    const client = createClient([
      verificationRow(
        'ses_workspace',
        'key_workspace',
        'worktree_11111111-1111-4111-8111-111111111111'
      ),
      verificationRow('ses_standalone', 'key_standalone'),
    ]);
    const pending: PendingMutation[] = [];
    mockVerifyPrLink.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    const onPrChanged = jest.fn();
    const unmount = await mountStandalone(client, onPrChanged);
    try {
      await waitFor(() => pending.length === 1);
      await act(async () => {
        pending[0]!.resolve({ associatedPr: null });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => pending.length === 2);
      await act(async () => {
        pending[1]!.resolve({ associatedPr: { url: 'https://example.com/pr/1' } });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => onPrChanged.mock.calls.length === 1);
      expect(onPrChanged).toHaveBeenCalledWith({ hasWorkspace: false });
    } finally {
      await unmount();
      client.clear();
    }
  });

  it('reports workspace participation when a workspace-linked session changed PR later in the pass', async () => {
    const client = createClient([
      verificationRow('ses_standalone', 'key_standalone'),
      verificationRow(
        'ses_workspace',
        'key_workspace',
        'worktree_11111111-1111-4111-8111-111111111111'
      ),
    ]);
    const pending: PendingMutation[] = [];
    mockVerifyPrLink.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    const onPrChanged = jest.fn();
    const unmount = await mountStandalone(client, onPrChanged);
    try {
      await waitFor(() => pending.length === 1);
      await act(async () => {
        pending[0]!.resolve({ associatedPr: { url: 'https://example.com/pr/1' } });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => pending.length === 2);
      await act(async () => {
        pending[1]!.resolve({ associatedPr: { url: 'https://example.com/pr/2' } });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => onPrChanged.mock.calls.length === 1);
      expect(onPrChanged).toHaveBeenCalledWith({ hasWorkspace: true });
    } finally {
      await unmount();
      client.clear();
    }
  });

  it('reports workspace participation once for a workspace-linked session', async () => {
    const client = createClient([
      verificationRow(
        'ses_workspace',
        'key_workspace',
        'worktree_11111111-1111-4111-8111-111111111111'
      ),
    ]);
    const pending: PendingMutation[] = [];
    mockVerifyPrLink.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    const onPrChanged = jest.fn();
    const unmount = await mountStandalone(client, onPrChanged);
    try {
      await waitFor(() => pending.length === 1);
      await act(async () => {
        pending[0]!.resolve({ associatedPr: { url: 'https://example.com/pr/1' } });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => onPrChanged.mock.calls.length === 1);
      expect(onPrChanged).toHaveBeenCalledWith({ hasWorkspace: true });
    } finally {
      await unmount();
      client.clear();
    }
  });

  it('flushes a pending notification on unmount', async () => {
    const client = createClient([
      verificationRow('ses_1', 'key_1'),
      verificationRow('ses_2', 'key_2'),
    ]);
    const pending: PendingMutation[] = [];
    mockVerifyPrLink.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        })
    );
    const onPrChanged = jest.fn();
    const unmount = await mountStandalone(client, onPrChanged);
    try {
      await waitFor(() => pending.length === 1);
      await act(async () => {
        pending[0]!.resolve({ associatedPr: { url: 'https://example.com/pr/1' } });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await waitFor(() => pending.length === 2);
      expect(onPrChanged).not.toHaveBeenCalled();
      await unmount();
      expect(onPrChanged).toHaveBeenCalledTimes(1);
      expect(onPrChanged).toHaveBeenCalledWith({ hasWorkspace: false });
      await act(async () => {
        pending[1]!.resolve({ associatedPr: null });
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(onPrChanged).toHaveBeenCalledTimes(1);
    } finally {
      await unmount();
      client.clear();
    }
  });
});
