import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useChatStackInfo } from './useChatStackInfo';
import { workspaceSummaryFixture } from './hooks/workspace-summary-test-fixtures';

const currentWorktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
const parentWorktreeId = 'worktree_12345678-1234-4234-9234-123456789abd';
const parentSessionId = 'ses_12345678901234567890123456';
const agentCloudSessionId = 'agent_12345678-1234-4234-9234-123456789abc';
const workspaceCloudSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
let mockParentWorktreeId: string | null = null;
let mockParentSummaryCloudId: string | null = null;
let mockSessionLookup: { session_id: string; cloud_agent_session_id: string } | null = null;
const mockUseQuery = jest.fn<{ data: undefined }, [unknown]>(() => ({ data: undefined }));
const mockGetSessionQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['session-lookup', input],
}));

jest.mock('./hooks/useWorkspaceSummaries', () => ({
  useWorkspaceSummaryLookup: () => ({
    workspaces: [
      workspaceSummaryFixture({
        worktreeId: currentWorktreeId,
        parentWorktreeId: mockParentWorktreeId,
        branch: 'feature',
      }),
      ...(mockParentWorktreeId
        ? [
            workspaceSummaryFixture({
              worktreeId: parentWorktreeId,
              branch: 'main',
              latestSessionId: parentSessionId,
              cloudAgentSessionId: mockParentSummaryCloudId,
            }),
          ]
        : []),
    ],
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  skipToken: Symbol('skipToken'),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    const result = mockUseQuery(options);
    const [kind, input] = options.queryKey;
    return kind === 'session-lookup' &&
      typeof input === 'object' &&
      input !== null &&
      'session_id' in input &&
      input.session_id === mockSessionLookup?.session_id
      ? { data: mockSessionLookup }
      : result;
  },
}));
jest.mock('jotai', () => ({ atom: jest.fn(), useSetAtom: () => jest.fn() }));
jest.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/cloud/chat' }));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      get: { queryOptions: mockGetSessionQueryOptions },
    },
  }),
  useRawTRPCClient: () => ({}),
}));

function Probe({ stackMenuOpen = false }: { stackMenuOpen?: boolean }) {
  useChatStackInfo({
    enabled: true,
    userId: 'user-1',
    currentWorktreeId,
    cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    repository: 'example/repo',
    stackMenuOpen,
    openSession: jest.fn(),
  });
  return null;
}

beforeEach(() => {
  mockUseQuery.mockClear();
  mockGetSessionQueryOptions.mockClear();
  mockParentWorktreeId = null;
  mockParentSummaryCloudId = null;
  mockSessionLookup = null;
});

it('does not fetch git changes just to open a standalone workspace', () => {
  renderToStaticMarkup(createElement(Probe, { stackMenuOpen: true }));
  expect(mockUseQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: ['worktree-changes', 'user-1', null, ['worktree', currentWorktreeId]],
      enabled: false,
    })
  );
});

it('does not read saved changes while the stack menu is closed', () => {
  mockParentWorktreeId = parentWorktreeId;
  renderToStaticMarkup(createElement(Probe, { stackMenuOpen: false }));
  expect(mockGetSessionQueryOptions).toHaveBeenCalledWith(expect.any(Symbol), expect.anything());
  expect(mockUseQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: ['worktree-changes', 'user-1', null, ['worktree', currentWorktreeId]],
      enabled: false,
    })
  );
  expect(mockUseQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: ['worktree-changes', 'user-1', null, ['worktree', parentWorktreeId]],
      enabled: false,
    })
  );
});

it('compares a stacked workspace with its parent when the stack menu is open', () => {
  mockParentWorktreeId = parentWorktreeId;
  renderToStaticMarkup(createElement(Probe, { stackMenuOpen: true }));
  expect(mockUseQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: ['worktree-changes', 'user-1', null, ['worktree', currentWorktreeId]],
      enabled: true,
    })
  );
});

it('does not read parent saved changes through a legacy agent session id', () => {
  mockParentWorktreeId = parentWorktreeId;
  mockSessionLookup = { session_id: parentSessionId, cloud_agent_session_id: agentCloudSessionId };
  renderToStaticMarkup(createElement(Probe, { stackMenuOpen: true }));
  expect(mockUseQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: ['worktree-changes', 'user-1', null, ['worktree', parentWorktreeId]],
      enabled: false,
    })
  );
});

it('reads parent saved changes through a control-plane session id', () => {
  mockParentWorktreeId = parentWorktreeId;
  mockSessionLookup = {
    session_id: parentSessionId,
    cloud_agent_session_id: workspaceCloudSessionId,
  };
  renderToStaticMarkup(createElement(Probe, { stackMenuOpen: true }));
  expect(mockUseQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: ['worktree-changes', 'user-1', null, ['worktree', parentWorktreeId]],
      enabled: true,
    })
  );
});

it('uses the summary cloud session ID without looking up the parent session again', () => {
  mockParentWorktreeId = parentWorktreeId;
  mockParentSummaryCloudId = workspaceCloudSessionId;
  renderToStaticMarkup(createElement(Probe, { stackMenuOpen: true }));
  expect(mockGetSessionQueryOptions).toHaveBeenCalledWith(expect.any(Symbol), expect.anything());
  expect(mockUseQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: ['worktree-changes', 'user-1', null, ['worktree', parentWorktreeId]],
      enabled: true,
    })
  );
});
