/* eslint-disable max-lines -- one mounted suite covers the council route's gate and its specialist guard */

// Two surfaces of the council route:
// 1. the gate. A platform the server refuses to store council for (Bitbucket)
//    must read as unavailable, never as an editor whose saves are discarded.
// 2. the specialist minimum. Disabling specialists below `COUNCIL_MIN_SPECIALISTS`
//    would persist `enabled: true` on a council that `isCouncilActive` never
//    runs, so the toggle that would cross that line must not write.
// 3. the unit of write. An organization with no stored council reads off, and a
//    save that enables the council, or opts a repository in, carries the council
//    config the org PATCH needs to store one; switching council off clears the
//    opt-in ids in the same save.

import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { councilRepositoryRowHeight } from '@/lib/code-reviewer-council-view';
import { COUNCIL_SAVE_DEBOUNCE_MS } from '@/lib/hooks/council-save-senders';
import { clearReviewConfigSaveSenders } from '@/lib/hooks/review-config-save-senders';
import { CREATE_ORGANIZATION_HREF } from '@/lib/organization-navigation';
import { billingHrefFor } from '@/lib/trial-refusal';
import type * as TrialRefusal from '@/lib/trial-refusal';
import { act } from '@/test/renderer';
import {
  createTestQueryClient,
  renderWithProviders as renderWithProvidersBase,
  type RenderWithProvidersResult,
} from '@/test/render-with-providers';

import CouncilRoute from './council';

type ToggleProps = {
  title: string;
  value: boolean;
  disabled?: boolean;
  onValueChange?: (value: boolean) => void;
};

type ChoiceProps = {
  label?: string;
  accessibleName?: string;
  selected: boolean;
  disabled?: boolean;
  multi?: boolean;
  onPress?: () => void;
};

/** The one field the app's organization list answer carries for the switcher. */
type OrganizationMembership = { organizationId: string };

type SavedPatch = {
  organizationId?: string;
  platform?: string;
  council?: {
    enabled?: boolean;
    specialists: { id: string; enabled: boolean }[];
    required_labels?: string[];
  } | null;
  councilEnabledRepositoryIds?: (number | string)[];
};

const state = vi.hoisted(() => ({
  scope: 'org-1',
  platform: 'github' as 'github' | 'gitlab' | 'bitbucket',
  gate: { allowed: true, pending: false },
  configEnabled: [] as boolean[],
  githubEnabled: [] as boolean[],
  gitlabEnabled: [] as boolean[],
  configFailure: null as unknown,
  config: { data: null as unknown, isFetching: false, isError: false, refetch: vi.fn() },
  bodyStatus: 'ready' as 'ready' | 'loading',
  fontScale: 1,
  repositories: [{ id: 1, fullName: 'kilo/app' }],
  choiceRenders: new Map<string, number>(),
  toastErrors: [] as string[],
  toggleProps: [] as ToggleProps[],
  choiceProps: [] as ChoiceProps[],
  patches: [] as SavedPatch[],
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  setOrganizationId: vi.fn(),
  gateReason: null as string | null,
  orgs: undefined as OrganizationMembership[] | undefined,
  /** The entitlement retry the screen offers, and the read's busy state. */
  retryEntitlement: vi.fn(),
  entitlementFetching: false,
  /** What the role read answers for the reader of this refusal. */
  canManageBilling: false,
  /** Platform the status surfaces render on, and the iOS announcement spy. */
  platformOS: 'android' as 'android' | 'ios',
  announceForAccessibility: vi.fn(),
}));

const specialists = vi.hoisted(() => [
  { id: 'security', role: 'security', name: 'Security', enabled: true, required: false, lens: '' },
  {
    id: 'performance',
    role: 'performance',
    name: 'Performance',
    enabled: true,
    required: false,
    lens: '',
  },
  {
    id: 'testing',
    role: 'testing',
    name: 'Test coverage',
    enabled: false,
    required: false,
    lens: '',
  },
]);

const reviewConfigKey = vi.hoisted(() => (scope: string, platform: string): string[] => [
  'reviewConfig',
  scope,
  platform,
]);

vi.mock('@shopify/flash-list', async () => {
  const { createElement: create } = await import('react');
  // Spell out the laid-out cell geometry instead of importing the production
  // estimate, so an undercounted viewport height makes the stub hide the
  // clipped row the way a real FlashList would.
  const rowHeightForScale = (scale: number) => Math.max(48, 21 + 17.5 * scale) + 0.5;
  type FlashItem = { id: number | string; fullName: string };
  return {
    FlashList: (props: {
      data?: FlashItem[];
      renderItem: (info: { item: FlashItem; index: number }) => ReactNode;
      style?: { height?: number; flex?: number };
    }) => {
      const height =
        props.style && typeof props.style.height === 'number'
          ? props.style.height
          : Number.POSITIVE_INFINITY;
      const data = props.data ?? [];
      const visible = Number.isFinite(height)
        ? Math.min(
            data.length,
            Math.max(0, Math.floor(height / rowHeightForScale(state.fontScale) + 1e-9))
          )
        : data.length;
      return create(
        'FlashList',
        props,
        data
          .slice(0, visible)
          .map((item, index) =>
            create('FlashListRow', { key: String(item.id) }, props.renderItem({ item, index }))
          )
      );
    },
  };
});
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: state.announceForAccessibility },
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  Platform: {
    get OS() {
      return state.platformOS;
    },
  },
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: state.fontScale }),
}));
// The reviewer permission hook now observes the shared memberships read, whose
// owner gates it on the auth token; this suite exercises the council screen.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('expo-router', () => ({
  useNavigation: () => ({ isFocused: () => true }),
  useRouter: () => ({ push: state.routerPush, replace: state.routerReplace }),
}));
// The refusal's switch step hands off through the push-then-retire hook (a
// literal `router.replace` crashes Android Fabric); assert the
// destination it is given.
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: state.routerReplace }),
}));
vi.mock('@/lib/hooks/use-reviewer-route-params', () => ({
  useReviewerRouteParams: () => ({ scope: state.scope, platform: state.platform }),
}));
vi.mock('@/lib/hooks/use-reviewer-council', () => ({
  useCouncilGate: () => ({
    ...state.gate,
    refusalReason: state.gateReason,
    retryEntitlement: state.retryEntitlement,
    entitlementFetching: state.entitlementFetching,
  }),
  enabledSpecialistCount: (council: { specialists: { enabled: boolean }[] }) =>
    council.specialists.filter(entry => entry.enabled).length,
}));
// The screen and the save hook both read the default council from this module;
// mocking it here keeps the rendered roster and the saved roster identical.
vi.mock('@/lib/code-reviewer-council', async importOriginal => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    defaultCouncilConfig: () => ({
      enabled: false,
      aggregation_strategy: 'advisory',
      specialists: [...specialists],
    }),
  };
});
// The refusal reads the reader's billing role from the shared membership list;
// the suite holds that answer in state so one case can be the role that may
// change the plan and the next the member who cannot. `billingHrefFor` stays
// the real function, so the asserted route is the one the app builds.
vi.mock('@/lib/trial-refusal', async () => {
  const actual = await vi.importActual<typeof TrialRefusal>('@/lib/trial-refusal');
  return { ...actual, useCanManageBilling: () => state.canManageBilling };
});
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryOptions: () => ({ queryKey: ['organizations', 'list'] }) },
    },
  }),
  trpcClient: {
    organizations: {
      reviewAgent: {
        patchReviewConfig: {
          // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
          mutate: (vars: SavedPatch) => {
            state.patches.push(vars);
            return Promise.resolve({ success: true });
          },
        },
      },
    },
  },
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ setOrganizationId: vi.fn() }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<object>();
  return { ...actual, useQuery: () => ({ data: state.orgs }) };
});
vi.mock('@/lib/hooks/use-code-reviewer', async () => {
  const { useSyncExternalStore } = await import('react');
  const { useQueryClient } = await import('@tanstack/react-query');
  const emptyGitLabRepositories: never[] = [];
  return {
    isPersonal: (scope: string) => scope === 'personal',
    useReviewConfigQueryKey: reviewConfigKey,
    useReviewConfigCacheReader: (scope: string, platform: string) => {
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const queryClient = useQueryClient();
      return () => queryClient.getQueryData(reviewConfigKey(scope, platform));
    },
    useReviewConfig: (scope: string, platform: string, options?: { enabled?: boolean }) => {
      state.configEnabled.push(options?.enabled ?? true);
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const queryClient = useQueryClient();
      const queryKey = reviewConfigKey(scope, platform);
      // eslint-disable-next-line react-hooks/rules-of-hooks
      useSyncExternalStore(
        // eslint-disable-next-line promise/prefer-await-to-callbacks -- a cache subscription is callback-based by design
        callback =>
          queryClient.getQueryCache().subscribe(() => {
            // eslint-disable-next-line promise/prefer-await-to-callbacks -- a cache subscription is callback-based by design
            callback();
          }),
        () => queryClient.getQueryData(queryKey) ?? state.config.data
      );
      const data = queryClient.getQueryData(queryKey) ?? state.config.data;
      return { ...state.config, data };
    },
    announceReviewerSaveFailure: (error: unknown, fallback: string) => {
      state.toastErrors.push(error instanceof Error ? error.message : fallback);
    },
    useGitHubRepositories: (_scope: string, enabled: boolean) => {
      state.githubEnabled.push(enabled);
      return {
        data: { repositories: state.repositories },
        isLoading: false,
        isError: false,
      };
    },
    useGitLabRepositories: (_scope: string, enabled: boolean) => {
      state.gitlabEnabled.push(enabled);
      return { data: { repositories: emptyGitLabRepositories }, isLoading: false, isError: false };
    },
  };
});
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  useQueryBodyState: () => ({
    body: { status: state.bodyStatus },
    exhausted: false,
    retry: vi.fn(),
  }),
  queryBodyFailure: () => state.configFailure,
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: {
    error: (message: string) => {
      state.toastErrors.push(message);
    },
    success: vi.fn(),
    warning: vi.fn(),
  },
}));
vi.mock('@/components/code-reviewer/reviewer-header', () => ({ ReviewerHeader: 'ReviewerHeader' }));
vi.mock('@/components/code-reviewer/reviewer-error-screen', () => ({
  ReviewerErrorScreen: 'ReviewerErrorScreen',
}));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/empty-state', () => ({
  // The refusal's actions are what this suite presses, so the stub carries
  // their label, busy state and handler the way the real `StateAction`'s
  // button does; the real module would pull the button's native graph into
  // this render suite.
  StateAction: (props: { label: string; onPress?: () => void; loading?: boolean }) =>
    createElement(
      'Pressable',
      {
        accessibilityLabel: props.label,
        onPress: props.onPress,
        loading: props.loading === true,
      },
      createElement('Text', null, props.label)
    ),
  // The real state wraps its title and description in `Text` nodes; the stub
  // mirrors that, so the suite's rendered-text assertions read both.
  EmptyState: (props: { title?: string; description?: string; action?: ReactNode }) =>
    createElement(
      'EmptyState',
      null,
      props.title === undefined ? null : createElement('Text', null, props.title),
      props.description === undefined ? null : createElement('Text', null, props.description),
      props.action ?? null
    ),
}));
vi.mock('@/components/ui/preference-row', () => ({
  PreferenceRow: (props: ToggleProps) => {
    state.toggleProps.push(props);
    return createElement('PreferenceRow', props);
  },
}));
vi.mock('@/components/ui/icons', () => ({
  ArrowRight: 'ArrowRight',
  Building2: 'Building2',
  CreditCard: 'CreditCard',
  Lock: 'Lock',
  Plus: 'Plus',
  RotateCcw: 'RotateCcw',
  Users: 'Users',
  ShieldCheck: 'ShieldCheck',
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: ChoiceProps) => {
    state.choiceProps.push(props);
    const name = props.accessibleName ?? props.label;
    if (name) {
      state.choiceRenders.set(name, (state.choiceRenders.get(name) ?? 0) + 1);
    }
    return createElement('ChoiceRow', props);
  },
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: (props: { children?: ReactNode }) =>
    createElement('RadioGroup', null, props.children),
}));
vi.mock('@/components/ui/input', () => ({ Input: 'TextInput' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
// `Button` draws its spinner through the activity indicator, whose icon barrel
// deep-imports lucide; lucide's ESM pulls react-native-svg, whose CJS entry
// requires the React Native package itself (`import typeof`), which Node's
// loader cannot parse. This suite presses the real Button but never asserts
// the spinner, so the indicator is a stub here like in the other render suites.
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return { Text: 'Text', TextClassContext: createContext<string | undefined>(undefined) };
});
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode; nestedScrollEnabled?: boolean }) =>
    createElement('TabScreenScrollView', props, props.children),
}));

type MountedRenderer = RenderWithProvidersResult['renderer'];

const renderedTexts = (renderer: MountedRenderer) =>
  renderer.root
    .findAll(node => String(node.type) === 'Text')
    .flatMap(node => node.props.children as unknown[])
    .filter((value): value is string => typeof value === 'string');

const specialistToggle = (title: string) =>
  state.toggleProps.findLast(props => props.title === title);

const repositoryChoice = (label: string) =>
  state.choiceProps.findLast(props => props.accessibleName === label || props.label === label);

type LabelFieldProps = {
  value: string;
  editable?: boolean;
  accessibilityState?: { disabled?: boolean };
  onChangeText: (value: string) => void;
  onEndEditing: () => void;
};

const labelField = (renderer: MountedRenderer) =>
  renderer.root.findAll(node => String(node.type) === 'TextInput')[0]?.props as
    | LabelFieldProps
    | undefined;

// eslint-disable-next-line typescript-eslint/promise-function-async -- test wrapper returns the provider render promise
const renderWithProviders = (
  ui: Parameters<typeof renderWithProvidersBase>[0]
): Promise<RenderWithProvidersResult> => {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(reviewConfigKey(state.scope, state.platform), state.config.data);
  return renderWithProvidersBase(ui, { queryClient });
};

const flushCouncilSave = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(COUNCIL_SAVE_DEBOUNCE_MS);
    for (let index = 0; index < 10; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- flush the chained save microtasks in order
      await Promise.resolve();
    }
    await vi.advanceTimersByTimeAsync(0);
    for (let index = 0; index < 10; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- flush the settled mutation callbacks
      await Promise.resolve();
    }
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  state.scope = 'org-1';
  state.platform = 'github';
  state.gate.allowed = true;
  state.gate.pending = false;
  state.bodyStatus = 'ready';
  state.fontScale = 1;
  state.configEnabled.length = 0;
  state.githubEnabled.length = 0;
  state.gitlabEnabled.length = 0;
  state.configFailure = null;
  state.choiceRenders.clear();
  state.toggleProps.length = 0;
  state.choiceProps.length = 0;
  state.toastErrors.length = 0;
  state.repositories = [{ id: 1, fullName: 'kilo/app' }];
  state.patches.length = 0;
  state.routerPush.mockReset();
  state.routerReplace.mockReset();
  state.setOrganizationId.mockReset();
  state.gateReason = null;
  state.orgs = [];
  state.retryEntitlement.mockReset();
  state.entitlementFetching = false;
  state.canManageBilling = false;
  state.platformOS = 'android';
  state.announceForAccessibility.mockClear();

  state.config.data = {
    council: {
      enabled: true,
      aggregation_strategy: 'advisory',
      specialists: [...specialists],
    },
    selectedRepositoryIds: [1],
    councilEnabledRepositoryIds: [],
  };
});

afterEach(() => {
  clearReviewConfigSaveSenders();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('council route gate', () => {
  it('refuses Bitbucket for an entitled organisation instead of painting the editor', async () => {
    state.platform = 'bitbucket';

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    expect(renderedTexts(renderer)).toContain(
      'Council review is not available for Bitbucket repositories.'
    );
    // The refusal is the shared empty state: a title saying what is
    // unavailable above the sentence naming the platform.
    expect(renderedTexts(renderer)).toContain('Council review is unavailable');
    expect(renderer.root.findAll(node => String(node.type) === 'PreferenceRow')).toHaveLength(0);
    // The config read is what the editor needs; a refused platform never asks.
    expect(state.configEnabled).toEqual([false]);
    expect(state.githubEnabled).toEqual([false]);
    expect(state.gitlabEnabled).toEqual([false]);

    mounted.unmount();
  });

  it('explains a personal scope and offers the create-organization step', async () => {
    state.scope = 'personal';
    // A personal scope can never be entitled, so the gate reads refused there.
    state.gate.allowed = false;

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const texts = renderedTexts(renderer);
    expect(texts).toContain('Needs an Enterprise organization');
    expect(texts).toContain('Council review is not part of a personal account.');
    expect(texts).not.toContain('It needs an Enterprise organization.');
    expect(texts).not.toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. This organization does not have it right now.'
    );
    expect(texts).not.toContain('Council review is not available for Bitbucket repositories.');
    const action = renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .find(node => node.props.accessibilityLabel === 'Create an organization');
    expect(action).toBeDefined();
    const onPress = action?.props.onPress as (() => void) | undefined;
    await act(() => {
      onPress?.();
    });
    expect(state.routerPush).toHaveBeenCalledWith(CREATE_ORGANIZATION_HREF);
    expect(state.configEnabled.every(enabled => !enabled)).toBe(true);
    expect(state.githubEnabled.every(enabled => !enabled)).toBe(true);

    mounted.unmount();
  });

  it('offers the switch step to a personal reader who already has an organization', async () => {
    state.scope = 'personal';
    state.gate.allowed = false;
    state.orgs = [{ organizationId: 'org-1' }];

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const texts = renderedTexts(renderer);
    expect(texts).toContain('Needs an Enterprise organization');
    expect(texts).toContain('Council review is not part of a personal account.');
    expect(texts).not.toContain('It needs an Enterprise organization.');
    expect(texts).toContain('Switch organization');
    const action = renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .find(node => node.props.accessibilityLabel === 'Switch organization');
    expect(action).toBeDefined();
    const onPress = action?.props.onPress as (() => void) | undefined;
    await act(() => {
      onPress?.();
    });
    // The reviewer scope list replaces the refusal: it lists every
    // membership on one screen, and a pick there reopens the picked
    // account's council screen.
    expect(state.routerReplace).toHaveBeenCalledWith('/(app)/code-reviewer');

    mounted.unmount();
  });

  it('names an app update when the rollout flag is unavailable, and offers no step', async () => {
    state.gate.allowed = false;
    state.gateReason = 'flagUnavailable';
    // A reader who could change the plan still has no step here: an update is
    // the only thing that changes this answer.
    state.canManageBilling = true;

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const texts = renderedTexts(renderer);
    expect(texts).toContain(
      'Council review is not available for this organization yet. Update the app to the latest version to get it.'
    );
    expect(texts).not.toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. This organization does not have it right now.'
    );
    // The old neutral sentence promised a wait; the reader now gets the one
    // step that exists, so nothing may offer "try again later" again.
    expect(texts).not.toContain(
      'Council review is not available for this organization right now. Try again later.'
    );
    expect(renderer.root.findAll(node => String(node.type) === 'Pressable')).toHaveLength(0);
    expect(state.configEnabled.every(enabled => !enabled)).toBe(true);
    expect(state.githubEnabled.every(enabled => !enabled)).toBe(true);

    mounted.unmount();
  });

  it('keeps the create step while the organization list has not settled', async () => {
    state.scope = 'personal';
    state.gate.allowed = false;
    state.orgs = undefined;

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    expect(renderedTexts(renderer)).toContain('Create an organization');
    expect(renderedTexts(renderer)).not.toContain('Switch organization');

    mounted.unmount();
  });

  it('offers billing to a reader who can change the plan', async () => {
    state.gate.allowed = false;
    state.gateReason = 'refused';
    state.canManageBilling = true;

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const texts = renderedTexts(renderer);
    expect(texts).toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. This organization does not have it right now.'
    );
    expect(texts).not.toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. An organization owner can change the plan.'
    );
    expect(texts).not.toContain(
      'Council review is not part of a personal account. It needs an Enterprise organization.'
    );
    const action = renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .find(node => node.props.accessibilityLabel === 'Manage billing');
    expect(action).toBeDefined();
    const onPress = action?.props.onPress as (() => void) | undefined;
    await act(() => {
      onPress?.();
    });
    expect(state.routerPush).toHaveBeenCalledWith(billingHrefFor('org-1'));

    mounted.unmount();
  });

  it('names the owner to a reader who cannot change the plan, and offers no step', async () => {
    state.gate.allowed = false;
    state.gateReason = 'refused';
    state.canManageBilling = false;

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const texts = renderedTexts(renderer);
    expect(texts).toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. An organization owner can change the plan.'
    );
    expect(texts).not.toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. This organization does not have it right now.'
    );
    // The member cannot act on it in the app, so the step would be a dead end.
    expect(renderer.root.findAll(node => String(node.type) === 'Pressable')).toHaveLength(0);

    mounted.unmount();
  });

  it('offers a retry when the plan check failed, and re-runs that read once', async () => {
    state.gate.allowed = false;
    state.gateReason = 'entitlementErrored';
    // The role read has no bearing on a failed check: the retry is the step.
    state.canManageBilling = true;

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    expect(renderedTexts(renderer)).toContain(
      "Council review could not check this organization's plan. Retry to check again."
    );
    const action = renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .find(node => node.props.accessibilityLabel === 'Retry');
    expect(action).toBeDefined();
    expect(action?.props.loading).toBe(false);
    const onPress = action?.props.onPress as (() => void) | undefined;
    await act(() => {
      onPress?.();
    });
    expect(state.retryEntitlement).toHaveBeenCalledTimes(1);

    mounted.unmount();
  });

  it('reports the retry busy while the plan check re-runs', async () => {
    state.gate.allowed = false;
    state.gateReason = 'entitlementErrored';
    state.entitlementFetching = true;

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const action = renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .find(node => node.props.accessibilityLabel === 'Retry');
    expect(action?.props.loading).toBe(true);
    expect(state.retryEntitlement).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it('paints the editor for a supported, entitled organisation', async () => {
    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    expect(renderedTexts(renderer)).not.toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. This organization does not have it right now.'
    );
    expect(state.configEnabled).toContain(true);
    expect(state.githubEnabled).toContain(true);
    expect(state.gitlabEnabled.every(enabled => !enabled)).toBe(true);

    mounted.unmount();
  });

  it('keeps the surface blank while the entitlement read resolves', async () => {
    state.gate.allowed = false;
    state.gate.pending = true;
    state.configFailure = {
      variant: 'error',
      onRetry: vi.fn(),
      isRetrying: false,
    };

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    // Config and repository reads start with the entitlement read rather than
    // waiting for it to settle.
    expect(state.configEnabled).toContain(true);
    expect(state.githubEnabled).toContain(true);
    expect(state.gitlabEnabled.every(enabled => !enabled)).toBe(true);
    // A config error stays hidden behind the loading surface.
    expect(renderer.root.findAll(node => String(node.type) === 'ReviewerErrorScreen')).toHaveLength(
      0
    );

    expect(renderedTexts(renderer)).not.toContain(
      'Council review needs the Enterprise plan with an active subscription or trial. This organization does not have it right now.'
    );
    // The placeholder reserves the row primitive's own shape — a leading tile
    // and a subtitle line — so it cannot drift into a hand-sized box.
    const placeholders = renderer.root.findAll(node => String(node.type) === 'RowSkeleton');
    expect(placeholders.length).toBeGreaterThan(0);
    expect(placeholders.every(row => row.props.tile === true && row.props.subtitle === true)).toBe(
      true
    );

    mounted.unmount();
  });

  it('does not read config or repositories for a settled refusal', async () => {
    state.gate.allowed = false;
    state.gate.pending = false;
    state.gateReason = 'refused';
    state.configFailure = {
      variant: 'error',
      onRetry: vi.fn(),
      isRetrying: false,
    };

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    expect(state.configEnabled.every(enabled => !enabled)).toBe(true);
    expect(state.githubEnabled.every(enabled => !enabled)).toBe(true);
    expect(state.gitlabEnabled.every(enabled => !enabled)).toBe(true);
    expect(renderer.root.findAll(node => String(node.type) === 'ReviewerErrorScreen')).toHaveLength(
      0
    );

    mounted.unmount();
  });
});

describe('council specialist minimum', () => {
  it('does not save the toggle that would leave an enabled council below the minimum', async () => {
    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    await act(() => {
      specialistToggle('Performance')?.onValueChange?.(false);
    });
    await flushCouncilSave();

    expect(state.patches).toHaveLength(0);
    expect(state.toastErrors).toHaveLength(1);
    expect(state.toastErrors[0]).toContain('Select at least 2 specialists');

    mounted.unmount();
  });

  it('announces the below-minimum status on iOS', async () => {
    state.platformOS = 'ios';
    state.config.data = {
      council: {
        enabled: true,
        aggregation_strategy: 'advisory',
        specialists: specialists.map(({ id, role, name, required, lens }) => ({
          id,
          role,
          name,
          enabled: id === 'security',
          required,
          lens,
        })),
      },
      selectedRepositoryIds: [1],
      councilEnabledRepositoryIds: [],
    };

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    expect(renderedTexts(mounted.renderer)).toContain('Select at least 2 specialists. 1 selected.');
    expect(state.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(state.announceForAccessibility).toHaveBeenCalledWith(
      'Select at least 2 specialists. 1 selected.'
    );

    mounted.unmount();
  });

  it('keeps the below-minimum status as an Android polite live region without an imperative announcement', async () => {
    state.config.data = {
      council: {
        enabled: true,
        aggregation_strategy: 'advisory',
        specialists: specialists.map(({ id, role, name, required, lens }) => ({
          id,
          role,
          name,
          enabled: id === 'security',
          required,
          lens,
        })),
      },
      selectedRepositoryIds: [1],
      councilEnabledRepositoryIds: [],
    };

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    const status = mounted.renderer.root
      .findAll(node => String(node.type) === 'Text')
      .find(node => node.props.children === 'Select at least 2 specialists. 1 selected.');
    expect(status?.props.accessibilityLiveRegion).toBe('polite');
    expect(state.announceForAccessibility).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it('saves a specialist toggle while enough voters stay enabled', async () => {
    state.config.data = {
      council: {
        enabled: true,
        aggregation_strategy: 'advisory',
        specialists: specialists.map(({ id, role, name, required, lens }) => ({
          id,
          role,
          name,
          enabled: true,
          required,
          lens,
        })),
      },
      selectedRepositoryIds: [1],
      councilEnabledRepositoryIds: [],
    };

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    await act(() => {
      specialistToggle('Performance')?.onValueChange?.(false);
    });
    await flushCouncilSave();

    expect(state.patches).toHaveLength(1);
    expect(
      state.patches[0]?.council?.specialists.find(entry => entry.id === 'performance')?.enabled
    ).toBe(false);
    expect(state.toastErrors).toHaveLength(0);

    mounted.unmount();
  });
});

describe('council unit of write', () => {
  const noStoredCouncil = () => {
    state.config.data = {
      council: null,
      selectedRepositoryIds: [1],
      councilEnabledRepositoryIds: [],
    };
  };

  it('reads the switch off for an organization with no stored council', async () => {
    noStoredCouncil();

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    expect(specialistToggle('Council review')?.value).toBe(false);
    // A repository opt-in is a multi-select choice row, and one only runs
    // against a stored council, so the row stays closed until the switch
    // stores one.
    expect(repositoryChoice('kilo/app')?.disabled).toBe(true);

    mounted.unmount();
  });

  it('writes a council config in the save that turns the council on', async () => {
    noStoredCouncil();

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    await act(() => {
      specialistToggle('Council review')?.onValueChange?.(true);
    });
    await flushCouncilSave();

    expect(state.patches).toHaveLength(1);
    expect(state.patches[0]?.council?.enabled).toBe(true);
    expect(state.patches[0]?.council?.specialists).toHaveLength(specialists.length);

    mounted.unmount();
  });

  it('clears the repository opt-ins in the save that turns the council off', async () => {
    state.config.data = {
      council: {
        enabled: true,
        aggregation_strategy: 'advisory',
        specialists,
      },
      selectedRepositoryIds: [1],
      councilEnabledRepositoryIds: [1],
    };

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    await act(() => {
      specialistToggle('Council review')?.onValueChange?.(false);
    });
    await flushCouncilSave();

    expect(state.patches).toHaveLength(1);
    expect(state.patches[0]?.council?.enabled).toBe(false);
    expect(state.patches[0]?.councilEnabledRepositoryIds).toEqual([]);

    mounted.unmount();
  });
});

describe('council label gate', () => {
  it('announces the labels field as disabled while the configuration body loads', async () => {
    state.bodyStatus = 'loading';

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    expect(labelField(renderer)?.editable).toBe(false);
    expect(labelField(renderer)?.accessibilityState).toEqual({ disabled: true });

    mounted.unmount();
  });
  const commitLabels = async (mounted: RenderWithProvidersResult, text: string): Promise<void> => {
    const { renderer } = mounted;
    await act(() => {
      labelField(renderer)?.onChangeText(text);
    });
    await act(() => {
      labelField(renderer)?.onEndEditing();
    });
    await flushCouncilSave();
  };

  it('saves a pasted list with spaces around the commas', async () => {
    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    await commitLabels(mounted, ' council , deep review ');

    expect(state.patches).toHaveLength(1);
    expect(state.patches[0]?.council?.required_labels).toEqual(['council', 'deep review']);
    expect(state.toastErrors).toHaveLength(0);

    mounted.unmount();
  });

  it('saves a pasted list with spaces only after the commas', async () => {
    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    await commitLabels(mounted, ' council, deep review ');

    expect(state.patches).toHaveLength(1);
    expect(state.patches[0]?.council?.required_labels).toEqual(['council', 'deep review']);
    expect(state.toastErrors).toHaveLength(0);

    mounted.unmount();
  });

  it('refuses a list past the label count, keeps the draft and saves nothing', async () => {
    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const pasted = Array.from({ length: 21 }, (_, index) => `label-${index}`).join(', ');
    await commitLabels(mounted, pasted);

    expect(state.patches).toHaveLength(0);
    expect(state.toastErrors).toEqual(['Too many council labels. Use at most 20 labels.']);
    expect(labelField(renderer)?.value).toBe(pasted);

    mounted.unmount();
  });

  it('refuses a label past the length cap, keeps the draft and saves nothing', async () => {
    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const pasted = `ok, ${'a'.repeat(101)}`;
    await commitLabels(mounted, pasted);

    expect(state.patches).toHaveLength(0);
    expect(state.toastErrors).toEqual([
      'Council label too long. Each label must be 100 characters or fewer.',
    ]);
    expect(labelField(renderer)?.value).toBe(pasted);

    mounted.unmount();
  });

  it('isolates label keystrokes from the repository, specialist, and strategy sections', async () => {
    const mounted = await renderWithProviders(createElement(CouncilRoute));
    const { renderer } = mounted;
    await act(() => undefined);

    const choiceRendersBefore = state.choiceProps.length;
    const toggleRendersBefore = state.toggleProps.length;

    await act(() => {
      labelField(renderer)?.onChangeText('council');
    });

    expect(labelField(renderer)?.value).toBe('council');
    expect(state.choiceProps.length).toBe(choiceRendersBefore);
    expect(state.toggleProps.length).toBe(toggleRendersBefore);

    mounted.unmount();
  });
});

function makeRepositories(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    fullName: `kilo/repo-${index + 1}`,
  }));
}

function setSelectedRepositories(
  repositories: readonly { id: number; fullName: string }[],
  councilEnabledRepositoryIds: number[] = []
) {
  state.config.data = {
    council: {
      enabled: true,
      aggregation_strategy: 'advisory',
      specialists: [...specialists],
    },
    selectedRepositoryIds: repositories.map(repository => repository.id),
    councilEnabledRepositoryIds,
  };
}

function renderedRepositoryLabels(renderer: MountedRenderer): string[] {
  return renderer.root
    .findAll(node => String(node.type) === 'ChoiceRow')
    .map(node => {
      const props = node.props as { accessibleName?: string; label?: string };
      return props.accessibleName ?? props.label;
    })
    .filter(
      (label): label is string => typeof label === 'string' && label.startsWith('kilo/repo-')
    );
}

describe('council repository opt-ins', () => {
  it('keeps a grouped card at six rows and bounds longer selections to a six-row list', async () => {
    state.repositories = makeRepositories(6);
    setSelectedRepositories(state.repositories);

    const six = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);
    expect(six.renderer.root.findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
    expect(renderedRepositoryLabels(six.renderer)).toHaveLength(6);
    six.unmount();

    state.repositories = makeRepositories(10);
    setSelectedRepositories(state.repositories);

    const ten = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);
    const lists = ten.renderer.root.findAll(node => String(node.type) === 'FlashList');
    expect(lists).toHaveLength(1);
    const style = lists[0]?.props.style as { flex?: number; height?: number };
    expect(style.flex).toBe(0);
    // Six 48pt rows plus the 0.5pt hairline under each non-last grouped cell.
    expect(style.height).toBe(291);
    expect(lists[0]?.props.data).toHaveLength(10);
    expect(lists[0]?.props.nestedScrollEnabled).toBe(true);
    const outer = ten.renderer.root.find(node => String(node.type) === 'TabScreenScrollView');
    expect((outer.props as { nestedScrollEnabled?: boolean }).nestedScrollEnabled).toBe(true);
    expect(renderedRepositoryLabels(ten.renderer)).toEqual(
      makeRepositories(6).map(repository => repository.fullName)
    );

    ten.unmount();
  });

  it('sizes the bounded viewport from Dynamic Type cell heights', async () => {
    state.fontScale = 1.8;
    state.repositories = makeRepositories(10);
    setSelectedRepositories(state.repositories);

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    const list = mounted.renderer.root.find(node => String(node.type) === 'FlashList');
    const style = list.props.style as { height?: number };
    expect(style.height).toBe(6 * councilRepositoryRowHeight(1.8));
    expect(renderedRepositoryLabels(mounted.renderer)).toHaveLength(6);

    mounted.unmount();
  });

  it('truncates long repository names to one line with the full accessible name', async () => {
    const longName = `kilo/${'very-long-repository-'.repeat(6)}name`;
    state.repositories = [{ id: 1, fullName: longName }];
    setSelectedRepositories(state.repositories);

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    const row = mounted.renderer.root
      .findAll(node => String(node.type) === 'ChoiceRow')
      .find(node => (node.props as { accessibleName?: string }).accessibleName === longName);
    expect(row).toBeDefined();
    expect((row?.props as { label?: string } | undefined)?.label).toBeUndefined();
    const label = mounted.renderer.root
      .findAll(node => String(node.type) === 'Text')
      .find(node => (node.props as { children?: unknown }).children === longName);
    const labelProps = label?.props as
      | { numberOfLines?: number; ellipsizeMode?: string }
      | undefined;
    expect(labelProps?.numberOfLines).toBe(1);
    expect(labelProps?.ellipsizeMode).toBe('middle');

    mounted.unmount();
  });

  it('sizes the bounded viewport from measured cell heights', async () => {
    state.repositories = makeRepositories(10);
    setSelectedRepositories(state.repositories);

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    const list = mounted.renderer.root.find(node => String(node.type) === 'FlashList');
    const cell = list
      .findAll(node => String(node.type) === 'View')
      .find(node => typeof (node.props as { onLayout?: unknown }).onLayout === 'function');
    expect(cell).toBeDefined();
    if (!cell) {
      throw new Error('expected a measured repository cell');
    }
    const onLayout = (
      cell.props as {
        onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void;
      }
    ).onLayout;

    await act(() => {
      onLayout?.({ nativeEvent: { layout: { height: 60 } } });
    });

    const updated = mounted.renderer.root.find(node => String(node.type) === 'FlashList');
    const style = updated.props.style as { height?: number };
    expect(style.height).toBe(60 + 5 * councilRepositoryRowHeight(1));
    expect(renderedRepositoryLabels(mounted.renderer)).toHaveLength(6);

    mounted.unmount();
  });

  it('repaints only the toggled repository row inside the bounded list', async () => {
    state.repositories = makeRepositories(10);
    setSelectedRepositories(state.repositories);

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    const labels = makeRepositories(6).map(repository => repository.fullName);
    const before = new Map(labels.map(label => [label, state.choiceRenders.get(label) ?? 0]));

    await act(() => {
      repositoryChoice('kilo/repo-2')?.onPress?.();
    });

    expect(state.choiceRenders.get('kilo/repo-2')).toBe((before.get('kilo/repo-2') ?? 0) + 1);
    for (const name of labels.filter(label => label !== 'kilo/repo-2')) {
      expect(state.choiceRenders.get(name)).toBe(before.get(name));
    }

    mounted.unmount();
  });
});

describe('council coalesced saves', () => {
  it('coalesces rapid repository opt-ins into one patch and stays interactive', async () => {
    state.repositories = [
      { id: 1, fullName: 'kilo/app' },
      { id: 2, fullName: 'kilo/web' },
    ];
    state.config.data = {
      council: {
        enabled: true,
        aggregation_strategy: 'advisory',
        specialists: [...specialists],
      },
      selectedRepositoryIds: [1, 2],
      councilEnabledRepositoryIds: [],
    };

    const mounted = await renderWithProviders(createElement(CouncilRoute));
    await act(() => undefined);

    await act(() => {
      repositoryChoice('kilo/app')?.onPress?.();
    });
    expect(repositoryChoice('kilo/web')?.disabled).toBe(false);
    await act(() => {
      repositoryChoice('kilo/web')?.onPress?.();
    });

    expect(state.patches).toHaveLength(0);

    await flushCouncilSave();

    expect(state.patches).toHaveLength(1);
    expect(state.patches[0]?.councilEnabledRepositoryIds).toEqual([1, 2]);
    expect(state.patches[0]?.council).toBeUndefined();

    mounted.unmount();
  });
});
