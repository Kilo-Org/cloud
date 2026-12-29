import { type ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestRenderer } from '@/test/renderer';

import { SessionSandboxSection } from './session-sandbox-section';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn<() => void>(), dialog: null }),
}));
vi.mock('./environment-build-recovery-sheet', () => ({
  EnvironmentBuildRecoverySheet: 'EnvironmentBuildRecoverySheet',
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

function renderSandbox(
  overrides: Partial<ComponentProps<typeof SessionSandboxSection>> = {}
): TestRenderer.ReactTestRenderer {
  const element = (
    <SessionSandboxSection
      cloudAgentSessionId="workspace_session"
      organizationId={undefined}
      startFailed={false}
      isReadOnly={false}
      {...overrides}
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
    throw new Error('Session sandbox section did not mount');
  }
  return renderer;
}

function renderSection(organizationId: string | undefined) {
  renderSandbox({ organizationId });
  const sandboxQuery = captured.queries.find(options => options.queryKey[0] === 'getSandboxStatus');
  if (!sandboxQuery?.refetchInterval) {
    throw new Error('the sandbox read did not register a polling interval');
  }
  return sandboxQuery.refetchInterval;
}

function texts(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAllByType('Text')
    .flatMap(node => node.children.filter((child): child is string => typeof child === 'string'));
}

function viewEnvironmentBuildButton(root: TestRenderer.ReactTestInstance) {
  return root
    .findAllByType('Button')
    .find(node =>
      node
        .findAllByType('Text')
        .some(text => text.children.includes('agentChat.environment.viewEnvironmentBuild'))
    );
}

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

describe('SessionSandboxSection environment build recovery', () => {
  it('offers the build action only when a recovery environment id is present', () => {
    const withoutRecovery = renderSandbox({ environmentBuildRecoveryId: null });
    expect(viewEnvironmentBuildButton(withoutRecovery.root)).toBeUndefined();
    expect(withoutRecovery.root.findAllByType('EnvironmentBuildRecoverySheet')).toEqual([]);

    const recurrence = renderSandbox({ environmentBuildRecoveryId: 'env-1' });
    expect(viewEnvironmentBuildButton(recurrence.root)).toBeDefined();
    expect(texts(recurrence.root)).toContain('agentChat.environment.environmentBuildHint');
    expect(recurrence.root.findAllByType('EnvironmentBuildRecoverySheet')).toEqual([]);
  });

  it('opens on press and closes after the native dismissal finishes', () => {
    const mounted = renderSandbox({ environmentBuildRecoveryId: 'env-1' });
    const button = viewEnvironmentBuildButton(mounted.root);
    if (!button) {
      throw new Error('View environment build did not render');
    }
    TestRenderer.act(() => {
      (button.props.onPress as () => void)();
    });

    const openSheet = mounted.root.findByType('EnvironmentBuildRecoverySheet');
    expect(openSheet.props.visible).toBe(true);
    expect(openSheet.props.environmentId).toBe('env-1');

    TestRenderer.act(() => {
      (openSheet.props.onClose as () => void)();
    });
    const closingSheet = mounted.root.findByType('EnvironmentBuildRecoverySheet');
    expect(closingSheet.props.visible).toBe(false);
    expect(closingSheet.props.environmentId).toBe('env-1');

    TestRenderer.act(() => {
      (closingSheet.props.onDismiss as () => void)();
    });
    expect(mounted.root.findAllByType('EnvironmentBuildRecoverySheet')).toEqual([]);
  });

  it('closes the sheet when the recovery environment id changes or clears', () => {
    const mounted = renderSandbox({ environmentBuildRecoveryId: 'env-1' });
    const button = viewEnvironmentBuildButton(mounted.root);
    if (!button) {
      throw new Error('View environment build did not render');
    }
    TestRenderer.act(() => {
      (button.props.onPress as () => void)();
    });
    expect(mounted.root.findByType('EnvironmentBuildRecoverySheet').props.visible).toBe(true);

    renderSandbox({ environmentBuildRecoveryId: 'env-2' });
    const changed = mounted.root.findByType('EnvironmentBuildRecoverySheet');
    expect(changed.props.visible).toBe(false);
    expect(changed.props.environmentId).toBe('env-1');
    TestRenderer.act(() => {
      (changed.props.onDismiss as () => void)();
    });
    expect(mounted.root.findAllByType('EnvironmentBuildRecoverySheet')).toEqual([]);

    const reopenedButton = viewEnvironmentBuildButton(mounted.root);
    if (!reopenedButton) {
      throw new Error('View environment build did not render for the replacement environment');
    }
    TestRenderer.act(() => {
      (reopenedButton.props.onPress as () => void)();
    });
    expect(mounted.root.findByType('EnvironmentBuildRecoverySheet').props.environmentId).toBe(
      'env-2'
    );

    renderSandbox({ environmentBuildRecoveryId: null });
    const cleared = mounted.root.findByType('EnvironmentBuildRecoverySheet');
    expect(cleared.props.visible).toBe(false);
    expect(viewEnvironmentBuildButton(mounted.root)).toBeUndefined();
    TestRenderer.act(() => {
      (cleared.props.onDismiss as () => void)();
    });
    expect(mounted.root.findAllByType('EnvironmentBuildRecoverySheet')).toEqual([]);
  });
});
