import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { GroupDefaultPolicyScreen } from './group-default-policy-screen';

type BoundaryState = {
  organizationId: string | null;
  role: string;
  org: { plan: string } | null;
  isResolving: boolean;
};

type QueryState = {
  data?: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  error?: unknown;
  refetch: () => void;
};

type MutationState = {
  isPending: boolean;
  mutate: (input: unknown, options?: { onSuccess?: () => void }) => void;
};

type EditorProps = {
  disabled?: boolean;
  onChangeDraft?: (draft: unknown) => void;
};

const boundary = vi.hoisted((): { current: BoundaryState } => ({
  current: {
    organizationId: 'org-1',
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  },
}));
const settingsState = vi.hoisted((): { current: QueryState } => ({
  current: {
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  },
}));
const editorState = vi.hoisted((): { current: QueryState } => ({
  current: {
    data: { policyType: 'model_access', catalog: { providers: [] } },
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  },
}));
const mutationState = vi.hoisted(
  (): {
    current: { setDefaultPolicy: MutationState; removeDefaultPolicy: MutationState };
  } => ({
    current: {
      setDefaultPolicy: { isPending: false, mutate: vi.fn<MutationState['mutate']>() },
      removeDefaultPolicy: { isPending: false, mutate: vi.fn<MutationState['mutate']>() },
    },
  })
);
const editorProps = vi.hoisted((): { current: EditorProps } => ({ current: {} }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-native', () => ({
  View: 'View',
}));

vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
}));

vi.mock('@/components/organization/group-model-access-editor', () => ({
  GroupModelAccessEditorView: (props: Record<string, unknown>) => {
    editorProps.current = props as unknown as EditorProps;
    return createElement('GroupModelAccessEditorView', props);
  },
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));

vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));

vi.mock('@/components/organization/org-list-error-view', () => ({
  selectOrgListErrorView: () => ({ variant: 'neutral', showRetry: true }),
}));

vi.mock('@/components/query-error', () => ({
  QueryError: 'QueryError',
}));

vi.mock('@/components/screen-header', () => ({
  ScreenHeader: 'ScreenHeader',
}));

vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: 'TabScreenScrollView',
}));

vi.mock('@/components/ui/button', () => ({
  Button: (props: Record<string, unknown>) => createElement('Button', props),
}));

vi.mock('@/components/ui/icons', () => ({
  Lock: 'Lock',
}));

vi.mock('@/components/ui/row-skeleton', () => ({
  RowSkeleton: 'RowSkeleton',
}));

vi.mock('@/components/ui/screen-footer', () => ({
  ScreenFooter: 'ScreenFooter',
}));

vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: 'Skeleton',
}));

vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
}));

vi.mock('@/lib/hooks/use-org-groups-queries', () => ({
  useOrgGroupPolicySettings: () => settingsState.current,
  useOrgGroupPolicyEditorData: () => editorState.current,
  useOrgGroupMutations: () => mutationState.current,
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role: string | undefined) => role === 'owner' || role === 'billing_manager',
  useOrgBoundary: () => boundary.current,
}));

function findByType(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => node.type === type);
}

function mountScreen(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(GroupDefaultPolicyScreen));
  });
  if (ref.current === undefined) {
    throw new Error('screen did not render');
  }
  return ref.current;
}

function pressButton(root: ReactTestInstance, index = 0): void {
  const button = findByType(root, 'Button').at(index);
  if (button === undefined) {
    throw new Error('the button was not rendered');
  }
  act(() => {
    (button.props.onPress as () => void)();
  });
}

function changeDraft(mode: 'default' | 'all' | 'none' | 'selected'): void {
  const onChangeDraft = editorProps.current.onChangeDraft;
  if (onChangeDraft === undefined) {
    throw new Error('the editor view did not render');
  }
  act(() => {
    onChangeDraft({ mode, modelAllowList: [], providerAllowList: [] });
  });
}

beforeEach(() => {
  boundary.current = {
    organizationId: 'org-1',
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  };
  settingsState.current = {
    data: {
      defaultPolicies: [{ type: 'model_access', data: { mode: 'all' } }],
    },
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  };
  editorState.current = {
    data: { policyType: 'model_access', catalog: { providers: [] } },
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  };
  mutationState.current = {
    setDefaultPolicy: { isPending: false, mutate: vi.fn<MutationState['mutate']>() },
    removeDefaultPolicy: { isPending: false, mutate: vi.fn<MutationState['mutate']>() },
  };
  editorProps.current = {};
});

describe('GroupDefaultPolicyScreen guards', () => {
  it('shows the enterprise empty state on a lower plan', () => {
    boundary.current.role = 'owner';
    boundary.current.org = { plan: 'teams' };
    const renderer = mountScreen();
    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
  });

  it('denies a member without offering a change', () => {
    boundary.current.role = 'member';
    const renderer = mountScreen();
    expect(findByType(renderer.root, 'PermissionDenied')).toHaveLength(1);
    expect(findByType(renderer.root, 'Button')).toHaveLength(0);
    act(() => {
      renderer.unmount();
    });
  });

  it('renders the loading state while the policy settings load', () => {
    settingsState.current = {
      isPending: true,
      isError: false,
      isFetching: false,
      refetch: vi.fn<() => void>(),
    };
    const renderer = mountScreen();
    expect(findByType(renderer.root, 'Skeleton').length).toBeGreaterThan(0);
    act(() => {
      renderer.unmount();
    });
  });

  it('renders the error state with a retry', () => {
    const refetch = vi.fn<() => void>();
    settingsState.current = {
      isPending: false,
      isError: true,
      isFetching: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      refetch,
    };
    const renderer = mountScreen();
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(1);
    act(() => {
      renderer.unmount();
    });
  });
});

describe('GroupDefaultPolicyScreen save paths', () => {
  it('saves a changed default policy through setDefaultPolicy', () => {
    const renderer = mountScreen();
    changeDraft('none');
    pressButton(renderer.root);

    expect(mutationState.current.setDefaultPolicy.mutate).toHaveBeenCalledWith(
      { policy: { type: 'model_access', data: { mode: 'none' } } },
      expect.anything()
    );
    act(() => {
      renderer.unmount();
    });
  });

  it('removes the default policy when switched back to no default', () => {
    const renderer = mountScreen();
    changeDraft('default');
    pressButton(renderer.root);

    expect(mutationState.current.removeDefaultPolicy.mutate).toHaveBeenCalledWith(
      { policyType: 'model_access' },
      expect.anything()
    );
    act(() => {
      renderer.unmount();
    });
  });

  it('renders a billing manager read-only without a save action', () => {
    boundary.current.role = 'billing_manager';
    const renderer = mountScreen();

    expect(findByType(renderer.root, 'GroupModelAccessEditorView')).toHaveLength(1);
    expect(editorProps.current.disabled).toBe(true);
    expect(findByType(renderer.root, 'Button')).toHaveLength(0);
    act(() => {
      renderer.unmount();
    });
  });
});
