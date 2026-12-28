// Failed-save contract of the organization compute picker: a rejected save
// keeps the screen mounted, shows the localized refusal, and mirrors the
// sibling OptionList's organization role handling — a billing role gets the
// copy that offers the plan step and the inline account action, while an error
// supplied without a retry stays non-retriable.

import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { resetLeaveSettle } from '@/lib/navigation/leave-settle';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import { billingHrefFor } from '@/lib/trial-refusal';
import { type ComputeAllocationChoice, ComputeAllocationScreen } from './compute-allocation-screen';

vi.mock('react-native', () => ({
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: routerBack, push: routerPush }),
  useNavigation: () => ({
    isFocused: () => focus.focused,
    addListener: () => () => undefined,
    getState: () => ({ index: 0, routes: [{ key: 'route-this' }] }),
    getParent: () => undefined,
  }),
}));
// The refusal reads the reader's organization role from the memberships list.
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org_1', isLoaded: true }),
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: [{ organizationId: 'org_1', role: orgState.role }],
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => ({}),
}));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/platform-error-screen', () => ({
  PlatformErrorScreen: (props: {
    title?: string;
    variant?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
  }) => {
    errorScreen.props.push(props);
    return createElement('View', props);
  },
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: {
    accessibilityLabel?: string;
    accessibilityState?: { busy?: boolean };
    loading?: boolean;
    onPress?: () => void;
    children?: ReactNode;
  }) =>
    createElement(
      'View',
      {
        accessibilityLabel: props.accessibilityLabel,
        accessibilityState:
          props.accessibilityState ??
          (props.loading === undefined
            ? undefined
            : { busy: props.loading, disabled: props.loading }),
        loading: props.loading,
        onPress: props.onPress,
      },
      props.children
    ),
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: {
    accessibleName?: string;
    selected: boolean;
    busy: boolean;
    disabled: boolean;
    onPress: () => void;
  }) => createElement('View', { ...props, label: props.accessibleName }),
}));
vi.mock('@/components/ui/icons', () => ({ Cpu: 'Cpu' }));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: ({ children }: { children?: ReactNode }): ReactNode => children,
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: ({ children }: { children?: ReactNode }): ReactNode => children,
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: () => null }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: ({ children }: { children?: ReactNode }): ReactNode => children,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
}));

const routerBack = vi.hoisted(() => vi.fn());
const routerPush = vi.hoisted(() => vi.fn());
const orgState = vi.hoisted(() => ({ role: 'member' as string | undefined }));
const focus = vi.hoisted(() => ({ focused: true }));
const errorScreen = vi.hoisted(() => ({
  props: [] as {
    title?: string;
    variant?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
  }[],
}));

const CHOICES: readonly ComputeAllocationChoice[] = [
  { value: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' },
  { value: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
];
const CHOICE_LABEL = 'AWS EC2 · 2 vCPU · 4 GiB';

type SelectFn = (value: 'aws-ec2-4g' | 'aws-ec2-8g' | null) => Promise<unknown>;

/** A tRPC client rejection, as `readTrpcErrorField` reads it. */
function makeServerError(code: string, message: string): Error {
  return Object.assign(new Error(message), { data: { code, message } });
}

async function mount({
  onSelect,
  error = null,
  organizationId = 'org_1',
}: {
  onSelect?: SelectFn;
  error?: { variant: 'server'; onRetry?: () => void; isRetrying?: boolean } | null;
  organizationId?: string | null;
} = {}): Promise<TestRenderer.ReactTestRenderer> {
  const ref = { current: undefined as TestRenderer.ReactTestRenderer | undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(ComputeAllocationScreen, {
        title: 'Review compute',
        choices: CHOICES,
        selected: null,
        error,
        organizationId,
        onSelect: (onSelect ?? vi.fn<SelectFn>().mockResolvedValue(undefined)) as (
          value: string | null
        ) => Promise<unknown>,
      })
    );
    await Promise.resolve();
  });
  // oxlint-disable-next-line typescript-eslint/no-non-null-assertion -- act guarantees the ref is set; the linter's own preference cycle (assertion vs optional chain) makes a plain expression impossible
  return ref.current!;
}

type RowProps = {
  label: string;
  selected: boolean;
  busy: boolean;
  disabled: boolean;
  onPress: () => void;
};

function row(root: TestRenderer.ReactTestRenderer, label: string): RowProps {
  const found = root.root
    .findAll(node => String(node.type) === 'View' && node.props.label === label)
    .map(node => node.props as RowProps)[0];
  if (!found) {
    throw new Error(`row ${label} not found`);
  }
  return found;
}

function texts(root: TestRenderer.ReactTestRenderer): string[] {
  return root.root
    .findAll(node => String(node.type) === 'Text' && node.props.children != null)
    .flatMap(node =>
      Array.isArray(node.props.children) ? node.props.children : [node.props.children]
    )
    .filter((child): child is string => typeof child === 'string');
}

function retryButtons(
  root: TestRenderer.ReactTestRenderer
): { accessibilityLabel?: string; onPress?: () => void }[] {
  return root.root
    .findAll(
      node =>
        String(node.type) === 'View' && node.props.accessibilityLabel === i18n.t('common.retry')
    )
    .map(node => node.props as { accessibilityLabel?: string; onPress?: () => void });
}

function billingSteps(
  root: TestRenderer.ReactTestRenderer
): { accessibilityLabel?: string; onPress?: () => void }[] {
  const label = i18n.t('organization.hub.manageBilling');
  return root.root
    .findAll(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === label)
    .map(node => node.props as { accessibilityLabel?: string; onPress?: () => void });
}

async function press(pressable: () => void): Promise<void> {
  await act(async () => {
    pressable();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  resetLeaveSettle();
  routerBack.mockReset();
  routerPush.mockReset();
  orgState.role = 'member';
  focus.focused = true;
  errorScreen.props = [];
});

describe('ComputeAllocationScreen error state', () => {
  it('forwards the optional retry unchanged so an error without one stays non-retriable', async () => {
    await mount({ error: { variant: 'server' } });
    expect(errorScreen.props.at(-1)?.onRetry).toBeUndefined();

    const onRetry = vi.fn<() => void>();
    await mount({ error: { variant: 'server', onRetry } });
    expect(errorScreen.props.at(-1)?.onRetry).toBe(onRetry);
  });
});

describe('ComputeAllocationScreen failed save', () => {
  it('explains a known trial refusal with owner-naming copy and no step for a member', async () => {
    const renderer = await mount({
      onSelect: vi
        .fn<SelectFn>()
        .mockRejectedValue(makeServerError('FORBIDDEN', ORGANIZATION_TRIAL_EXPIRED_MESSAGE)),
    });
    await press(() => {
      row(renderer, CHOICE_LABEL).onPress();
    });

    expect(texts(renderer)).toContain(i18n.t('common.organizationTrialEnded'));
    expect(texts(renderer)).not.toContain(i18n.t('common.organizationTrialEndedBilling'));
    expect(billingSteps(renderer)).toHaveLength(0);
    expect(retryButtons(renderer)).toHaveLength(0);
  });

  it('offers a billing role the plan step and copy that offers it', async () => {
    orgState.role = 'owner';
    const renderer = await mount({
      onSelect: vi
        .fn<SelectFn>()
        .mockRejectedValue(makeServerError('FORBIDDEN', ORGANIZATION_TRIAL_EXPIRED_MESSAGE)),
    });
    await press(() => {
      row(renderer, CHOICE_LABEL).onPress();
    });

    const rendered = texts(renderer);
    expect(rendered).toContain(i18n.t('common.organizationTrialEndedBilling'));
    expect(rendered).not.toContain(i18n.t('common.organizationTrialEnded'));
    expect(retryButtons(renderer)).toHaveLength(0);

    const [step] = billingSteps(renderer);
    if (!step) {
      throw new Error('billing step not found');
    }
    expect(rendered).toContain(i18n.t('organization.hub.manageBilling'));
    act(() => {
      step.onPress?.();
    });
    expect(routerPush).toHaveBeenCalledWith(billingHrefFor('org_1'));
    expect(routerBack).not.toHaveBeenCalled();
  });
});
