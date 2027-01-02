/* eslint-disable max-lines -- one mounted suite drives the enterprise, role, read-only, and policy-mode mutation guards for one screen. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

import { GroupModelAccessPolicyScreen } from './group-model-access-policy-screen';

type QueryState = {
  data: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: ReturnType<typeof vi.fn>;
};

type BoundaryState = {
  organizationId: string | null;
  role: string | undefined;
  org: { plan: string } | null;
  isResolving: boolean;
};

const h = vi.hoisted(() => {
  const boundary: BoundaryState = {
    organizationId: 'org-1',
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  };
  const group: QueryState = {
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    error: undefined,
    refetch: vi.fn(),
  };
  const settings: QueryState = {
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    error: undefined,
    refetch: vi.fn(),
  };
  const editor: QueryState = {
    data: undefined,
    isPending: false,
    isError: false,
    isFetching: false,
    error: undefined,
    refetch: vi.fn(),
  };
  return {
    boundary,
    group,
    settings,
    editor,
    mutations: {
      setPolicy: { mutateAsync: vi.fn() },
      removePolicy: { mutateAsync: vi.fn() },
      setDefaultPolicy: { mutateAsync: vi.fn() },
      removeDefaultPolicy: { mutateAsync: vi.fn() },
    },
    errorView: { variant: 'generic', showRetry: false },
    leaveGuard: undefined as unknown,
    sideInsetMarginStyle: undefined as Record<string, number> | undefined,
  };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));

vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/organization/model-access-lists', () => ({
  ModelAllowList: 'ModelAllowList',
  ProviderAllowList: 'ProviderAllowList',
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/org-list-error-view', () => ({
  selectOrgListErrorView: () => h.errorView,
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/profiles/use-metadata-leave-guard', () => ({
  useMetadataLeaveGuard: (props: unknown) => {
    h.leaveGuard = props;
    return {
      dialog: null,
      handleDirtyChange: vi.fn(),
      leaveWithoutAsking: (leave: () => void) => {
        leave();
      },
    };
  },
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({
  Lock: 'Lock',
  SlidersHorizontal: 'SlidersHorizontal',
}));
vi.mock('@/components/ui/screen-footer', () => ({ ScreenFooter: 'ScreenFooter' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/screen-insets', () => ({
  useSideInsetStyle: () => ({}),
  useSideInsetMarginStyle: () => h.sideInsetMarginStyle,
}));

vi.mock('@/lib/hooks/use-org-groups-queries', () => ({
  useOrgGroup: () => h.group,
  useOrgGroupPolicySettings: () => h.settings,
  useOrgGroupPolicyEditorData: () => h.editor,
  useOrgGroupPolicyMutations: () => h.mutations,
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => h.boundary,
  isMoneyRole: (role: string | undefined) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
}));

const CATALOG = {
  providers: [
    {
      slug: 'anthropic',
      displayName: 'Anthropic',
      name: 'Anthropic',
      models: [
        {
          slug: 'anthropic/claude-opus-4',
          name: 'Claude Opus 4',
          endpoint: {
            provider_display_name: 'Anthropic',
            is_free: false,
            pricing: { prompt: '0', completion: '0' },
          },
        },
      ],
    },
  ],
};

const SELECTED_POLICY = {
  type: 'model_access',
  data: {
    mode: 'selected',
    model_allow_list: ['anthropic/claude-opus-4'],
    provider_allow_list: ['anthropic'],
  },
};

function resetQuery(query: QueryState, data?: unknown): void {
  query.data = data;
  query.isPending = false;
  query.isError = false;
  query.isFetching = false;
  query.error = undefined;
  query.refetch.mockReset();
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function mount(groupId: string | null): ReactTestInstance {
  act(() => {
    renderer = TestRenderer.create(createElement(GroupModelAccessPolicyScreen, { groupId }));
  });
  if (renderer === undefined) {
    throw new Error('screen did not render');
  }
  return renderer.root;
}

function rerender(groupId: string | null): ReactTestInstance {
  if (renderer === undefined) {
    throw new Error('screen is not mounted');
  }
  act(() => {
    renderer?.update(createElement(GroupModelAccessPolicyScreen, { groupId }));
  });
  return renderer.root;
}

function nodesOfType(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function modeControl(root: ReactTestInstance): ReactTestInstance {
  const control = nodesOfType(root, 'SegmentedControl').find(
    node =>
      node.props.accessibilityLabel === 'organizationModelAccess.policy.modeAccessibilityLabel'
  );
  if (control === undefined) {
    throw new Error('mode control was not rendered');
  }
  return control;
}

function modelListOnChange(
  root: ReactTestInstance
): (next: { modelAllowList: readonly string[]; providerAllowList: readonly string[] }) => void {
  const list = nodesOfType(root, 'ModelAllowList')[0];
  if (list === undefined) {
    throw new Error('model list was not rendered');
  }
  return list.props.onChange as (next: {
    modelAllowList: readonly string[];
    providerAllowList: readonly string[];
  }) => void;
}

async function pressSave(root: ReactTestInstance): Promise<void> {
  const save = nodesOfType(root, 'Button')[0];
  if (save === undefined) {
    throw new Error('save button was not rendered');
  }
  await act(async () => {
    (save.props.onPress as () => void)();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  h.boundary = {
    organizationId: 'org-1',
    role: 'owner',
    org: { plan: 'enterprise' },
    isResolving: false,
  };
  resetQuery(h.group, {
    group: {
      id: 'group-1',
      name: 'Engineering',
      memberIds: [],
      policies: [SELECTED_POLICY],
    },
  });
  resetQuery(h.settings, {
    defaultPolicies: [SELECTED_POLICY],
    policyRevision: 1,
  });
  resetQuery(h.editor, {
    policyType: 'model_access',
    catalog: CATALOG,
  });
  h.errorView = { variant: 'generic', showRetry: false };
  h.sideInsetMarginStyle = undefined;
  h.mutations.setPolicy.mutateAsync.mockReset().mockResolvedValue({});
  h.mutations.removePolicy.mutateAsync.mockReset().mockResolvedValue({});
  h.mutations.setDefaultPolicy.mutateAsync.mockReset().mockResolvedValue({});
  h.mutations.removeDefaultPolicy.mutateAsync.mockReset().mockResolvedValue({});
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('GroupModelAccessPolicyScreen guards', () => {
  it('shows the enterprise gate below Enterprise without reading policies', () => {
    h.boundary.org = { plan: 'teams' };
    const root = mount(null);

    expect(nodesOfType(root, 'EmptyState')[0]?.props.title).toBe(
      'organizationModelAccess.enterpriseOnlyTitle'
    );
  });

  it('denies a plain member', () => {
    h.boundary.role = 'member';
    const root = mount(null);

    expect(nodesOfType(root, 'PermissionDenied')).toHaveLength(1);
  });

  it('shows the loading skeleton while the policy or catalog is pending', () => {
    h.settings.isPending = true;
    const root = mount(null);

    expect(nodesOfType(root, 'Skeleton').length).toBeGreaterThan(0);
  });

  it('renders the shared error state when a read fails', () => {
    h.settings.isError = true;
    h.settings.error = new Error('failed');
    const root = mount(null);

    expect(nodesOfType(root, 'QueryError')).toHaveLength(1);
  });

  it('keeps rendering the editor when a retryable background refetch fails with cached data', () => {
    h.group.isError = true;
    h.group.error = new Error('offline');
    h.errorView = { variant: 'generic', showRetry: true };
    const root = mount('group-1');

    expect(nodesOfType(root, 'QueryError')).toHaveLength(0);
    expect(nodesOfType(root, 'ModelAllowList')).toHaveLength(1);
  });

  it('insets the non-selected policy body horizontally', () => {
    h.settings.data = { defaultPolicies: [], policyRevision: 1 };
    h.sideInsetMarginStyle = { marginLeft: 24, marginRight: 8 };
    const root = mount(null);

    expect(nodesOfType(root, 'ScrollView')[0]?.props.style).toEqual({
      marginLeft: 24,
      marginRight: 8,
    });
  });

  it('renders a billing manager read-only with no save action', () => {
    h.boundary.role = 'billing_manager';
    const root = mount(null);

    expect(nodesOfType(root, 'ScreenFooter')).toHaveLength(0);
    expect(nodesOfType(root, 'Button')).toHaveLength(0);
    expect(modeControl(root).props.disabled).toBe(true);
    expect(h.mutations.removePolicy.mutateAsync).not.toHaveBeenCalled();
    expect(h.mutations.setPolicy.mutateAsync).not.toHaveBeenCalled();
    expect(h.mutations.removeDefaultPolicy.mutateAsync).not.toHaveBeenCalled();
    expect(h.mutations.setDefaultPolicy.mutateAsync).not.toHaveBeenCalled();
  });
});

describe('GroupModelAccessPolicyScreen mutations', () => {
  it('removes a group policy for Use defaults', async () => {
    const root = mount('group-1');
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('default');
    });
    await pressSave(root);

    expect(h.mutations.removePolicy.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      groupId: 'group-1',
    });
    expect(h.mutations.setPolicy.mutateAsync).not.toHaveBeenCalled();
  });

  it('sets a group policy for All', async () => {
    const root = mount('group-1');
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('all');
    });
    await pressSave(root);

    expect(h.mutations.setPolicy.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      groupId: 'group-1',
      policy: { type: 'model_access', data: { mode: 'all' } },
    });
    expect(h.mutations.removePolicy.mutateAsync).not.toHaveBeenCalled();
  });

  it('removes the default policy for Use defaults', async () => {
    const root = mount(null);
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('default');
    });
    await pressSave(root);

    expect(h.mutations.removeDefaultPolicy.mutateAsync).toHaveBeenCalledTimes(1);
    expect(h.mutations.setDefaultPolicy.mutateAsync).not.toHaveBeenCalled();
  });

  it('sets the default policy for None', async () => {
    const root = mount(null);
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('none');
    });
    await pressSave(root);

    expect(h.mutations.setDefaultPolicy.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      policy: { type: 'model_access', data: { mode: 'none' } },
    });
    expect(h.mutations.removeDefaultPolicy.mutateAsync).not.toHaveBeenCalled();
  });

  it('ignores a save from a read-only billing manager', () => {
    h.boundary.role = 'billing_manager';
    const root = mount('group-1');

    expect(nodesOfType(root, 'Button')).toHaveLength(0);
    expect(h.mutations.removePolicy.mutateAsync).not.toHaveBeenCalled();
    expect(h.mutations.setPolicy.mutateAsync).not.toHaveBeenCalled();
  });

  it('keeps selected-list edits when switching away from Specific and back', () => {
    const root = mount('group-1');
    act(() => {
      modelListOnChange(root)({
        modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4'],
        providerAllowList: ['anthropic'],
      });
    });
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('all');
    });
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('selected');
    });

    expect(nodesOfType(root, 'ModelAllowList')[0]?.props.draft).toEqual({
      modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4'],
      providerAllowList: ['anthropic'],
    });
  });

  it('preserves a dirty draft across a background saved-policy refetch', () => {
    const root = mount('group-1');
    act(() => {
      modelListOnChange(root)({
        modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4'],
        providerAllowList: ['anthropic'],
      });
    });
    h.group.data = {
      group: {
        id: 'group-1',
        name: 'Engineering',
        memberIds: [],
        policies: [
          {
            type: 'model_access',
            data: {
              mode: 'selected',
              model_allow_list: ['anthropic/claude-opus-4', 'openai/gpt-5'],
              provider_allow_list: ['anthropic', 'openai'],
            },
          },
        ],
      },
    };
    const updated = rerender('group-1');

    expect(nodesOfType(updated, 'ModelAllowList')[0]?.props.draft).toEqual({
      modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4', 'openai/gpt-5'],
      providerAllowList: ['anthropic', 'openai'],
    });
  });

  it('does not revert a saved draft when the stale policy prop renders before the refetch', async () => {
    const root = mount('group-1');
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('all');
    });
    await pressSave(root);
    const updated = rerender('group-1');

    expect(modeControl(updated).props.value).toBe('all');
    expect(nodesOfType(updated, 'ModelAllowList')).toHaveLength(0);
  });

  it('keeps edits made after a save when the post-save refetch lands', async () => {
    const root = mount('group-1');
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('all');
    });
    await pressSave(root);
    act(() => {
      (modeControl(root).props.onChange as (mode: string) => void)('selected');
    });
    const editedDraft = {
      modelAllowList: ['openai/gpt-5'],
      providerAllowList: ['openai'],
    };
    act(() => {
      modelListOnChange(root)(editedDraft);
    });
    h.group.data = {
      group: {
        id: 'group-1',
        name: 'Engineering',
        memberIds: [],
        policies: [{ type: 'model_access', data: { mode: 'all' } }],
      },
    };
    const updated = rerender('group-1');

    expect(nodesOfType(updated, 'ModelAllowList')[0]?.props.draft).toEqual(editedDraft);
  });
});
