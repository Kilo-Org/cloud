import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { TestRenderer } from '@/test/renderer';

import { SessionSandboxSection } from './session-sandbox-section';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn<() => void>(), dialog: null }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn<() => void>(), success: vi.fn<() => void>() },
}));

type CapturedQueryOptions = {
  queryKey: readonly unknown[];
  refetchInterval?: (query: { state: { data?: unknown } }) => number | false;
};

const captured = vi.hoisted(() => ({ queries: [] as CapturedQueryOptions[] }));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: CapturedQueryOptions) => {
    captured.queries.push(options);
    return {
      data: undefined,
      isError: false,
      isFetching: false,
      isSuccess: false,
      refetch: vi.fn<() => void>(),
    };
  },
  useMutation: () => ({ mutate: vi.fn<() => void>(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn<() => Promise<void>>() }),
}));

vi.mock('@/lib/trpc', () => {
  const queries = {
    getSandboxStatus: {
      queryOptions: (input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['getSandboxStatus', input],
      }),
    },
    getWorkspaceSnapshotRecovery: {
      queryOptions: (input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['getWorkspaceSnapshotRecovery', input],
      }),
      queryKey: () => ['getWorkspaceSnapshotRecovery'],
    },
  };
  return {
    useTRPC: () => ({ cloudAgentNext: queries, organizations: { cloudAgentNext: queries } }),
    trpcClient: {
      cloudAgentNext: { removeWorkspaceSnapshot: { mutate: () => Promise.resolve({}) } },
      organizations: {
        cloudAgentNext: { removeWorkspaceSnapshot: { mutate: () => Promise.resolve({}) } },
      },
    },
  };
});

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  captured.queries.length = 0;
});

function renderSection(organizationId: string | undefined) {
  const element = (
    <SessionSandboxSection
      cloudAgentSessionId="workspace_session"
      organizationId={organizationId}
      startFailed={false}
      isReadOnly={false}
    />
  );
  TestRenderer.act(() => {
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  const sandboxQuery = captured.queries.find(options => options.queryKey[0] === 'getSandboxStatus');
  if (!sandboxQuery?.refetchInterval) {
    throw new Error('the sandbox read did not register a polling interval');
  }
  return sandboxQuery.refetchInterval;
}

function renderRecoverySection(props: {
  environmentBuildRecoveryId?: string | null;
  onOpenEnvironmentBuild?: () => void;
}) {
  const element = (
    <SessionSandboxSection
      cloudAgentSessionId="workspace_session"
      organizationId={undefined}
      startFailed
      isReadOnly={false}
      {...props}
    />
  );
  TestRenderer.act(() => {
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('SessionSandboxSection did not mount');
  }
  return renderer;
}

function renderedTexts(state: TestRenderer.ReactTestRenderer): string[] {
  return state.root.findAllByType('Text').map(node => {
    const children = node.props.children;
    return Array.isArray(children) ? children.join('') : String(children);
  });
}

function viewBuildButton(state: TestRenderer.ReactTestRenderer) {
  const label = i18n.t('agentChat.environment.viewEnvironmentBuild');
  return state.root
    .findAllByType('Button')
    .find(button => button.findAllByType('Text').some(node => node.props.children === label));
}

describe('SessionSandboxSection environment build recovery', () => {
  it('offers the build recovery action with its hint when recovery is offered', () => {
    const onOpenEnvironmentBuild = vi.fn<() => void>();
    const section = renderRecoverySection({
      environmentBuildRecoveryId: 'env-1',
      onOpenEnvironmentBuild,
    });

    expect(renderedTexts(section)).toContain(
      i18n.t('agentChat.environment.environmentBuildRecoveryHint')
    );
    const button = viewBuildButton(section);
    expect(button).toBeDefined();
    const onPress: unknown = button?.props.onPress;
    if (typeof onPress !== 'function') {
      throw new TypeError('the build recovery action is not pressable');
    }
    TestRenderer.act(() => {
      (onPress as () => void)();
    });
    expect(onOpenEnvironmentBuild).toHaveBeenCalledTimes(1);
  });

  it('hides the build recovery action without an environment or opener', () => {
    const withoutEnvironment = renderRecoverySection({
      environmentBuildRecoveryId: null,
      onOpenEnvironmentBuild: vi.fn<() => void>(),
    });
    expect(viewBuildButton(withoutEnvironment)).toBeUndefined();

    const withoutOpener = renderRecoverySection({ environmentBuildRecoveryId: 'env-1' });
    expect(viewBuildButton(withoutOpener)).toBeUndefined();
  });
});

describe('SessionSandboxSection polling', () => {
  it('polls while the sandbox can still change', () => {
    const interval = renderSection(undefined);

    for (const status of ['active', 'starting', 'stopping', 'unreachable', 'unknown'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(15_000);
    }
  });

  it('stops polling once the status settles', () => {
    const interval = renderSection(undefined);

    for (const status of ['sleeping', 'error'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(false);
    }
  });

  it('polls before the first answer arrives', () => {
    const interval = renderSection(undefined);

    expect(interval({ state: {} })).toBe(15_000);
  });

  it('applies the same rule to the organization-scoped read', () => {
    const interval = renderSection('org-a');

    expect(interval({ state: { data: { status: 'active' } } })).toBe(15_000);
    expect(interval({ state: { data: { status: 'error' } } })).toBe(false);
  });
});
