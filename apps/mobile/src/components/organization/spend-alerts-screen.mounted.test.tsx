/* eslint-disable max-lines -- one mounted suite for the spend view's state contract: four load states, the push agreement, and the validators' wiring share one mock harness. */

// The spend view's state contract, driven through the screen's own JSX with the
// tRPC layer mocked: the persisted draft, the saved confirmation, the load and
// save errors (retryable, draft kept), permission denial, the off state, and
// the push channel's agreement with the Notifications screen.

import { createElement, type ReactNode, useState } from 'react';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  type SpendAlertsFormDraft,
  SpendAlertsScreen,
} from '@/components/organization/spend-alerts-screen';
import { thresholdError } from '@/components/organization/spend-alert-validators';
import { formatList } from '@/lib/format';
import {
  NOTIFICATION_SETTINGS_SOURCES,
  SPEND_ALERT_ANOMALY_SETTINGS,
  SPEND_ALERT_MASTER_SETTING,
  SPEND_ALERT_THRESHOLD_SETTINGS,
} from '@/lib/settings-search/notification-sources';
import { MIN_TAP_TARGET_DP, TOUCH_TARGET_DP } from '@/lib/a11y/tap-target';
import { compiledLengthDp } from '@/test/native-dimensions';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const getQueryFn = vi.hoisted(() => vi.fn());
const saveMutationFn = vi.hoisted(() => vi.fn());
const announced = vi.hoisted(() => ({ success: vi.fn() }));
const router = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn() }));
const boundary = vi.hoisted(() => ({
  organizationId: undefined as string | undefined,
  role: 'owner',
  org: null as { organizationId: string } | null,
  isResolving: false,
}));

// The durable draft, controllable per case: a form's restore path needs the
// draft to land after the stored row painted, and an edit to beat it. Both
// states carry `save`/`clear`, because the real hook writes through while it
// still reports `loading`.
const formDraft = vi.hoisted(() => {
  const save = vi.fn<(value: unknown) => void>();
  const clear = vi.fn<() => void>();
  const current: {
    kind: 'loading' | 'ready';
    value: SpendAlertsFormDraft | null;
  } = { kind: 'ready', value: null };
  const useFormDraft = vi.fn(
    (_input: { userId?: string; isIdentityLoading: boolean; entityKey: string }) =>
      current.kind === 'loading'
        ? { kind: 'loading' as const, save, clear }
        : { kind: 'ready' as const, value: current.value, save, clear }
  );
  return { save, clear, current, useFormDraft };
});

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));
vi.mock('@/lib/persist/drafts', () => ({
  spendAlertsFormDraftKey: (organizationId: string | undefined) =>
    `spend-alerts-form:${organizationId ?? 'personal'}`,
}));
vi.mock('@/lib/persist/use-form-draft', () => ({ useFormDraft: formDraft.useFormDraft }));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    spendAlerts: {
      get: {
        queryOptions: (input: Record<string, unknown>, options: Record<string, unknown> = {}) => ({
          queryKey: ['spendAlerts', 'get', input],
          queryFn: getQueryFn,
          ...options,
        }),
        pathFilter: () => ({ queryKey: [['spendAlerts', 'get']] }),
      },
      save: {
        mutationOptions: (options: Record<string, unknown> = {}) => ({
          ...options,
          mutationFn: saveMutationFn,
          mutationKey: ['spendAlerts', 'save'],
        }),
      },
    },
  }),
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: announced }));
vi.mock('expo-router', () => ({ useRouter: () => router }));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Switch: 'Switch',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
// The settings-search wrappers read the route's target from the scroll context.
// The mock keeps each target addressable so the suite can assert which controls
// the index can reach, and renders the rows exactly as the real one does.
vi.mock('@/components/settings-search/settings-target', () => ({
  SettingsSearchScrollView: ({
    settingsTarget,
    children,
  }: {
    settingsTarget?: string;
    children?: ReactNode;
  }) => createElement('SettingsSearchScrollView', { settingsTarget }, children),
  SettingsTarget: ({ item, children }: { item: { id: string }; children?: ReactNode }) =>
    createElement('SettingsTarget', { item }, children),
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'DirectionalChevronRight',
}));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
// The shared row primitives reach the icon barrel through their trailing cells;
// its lucide modules cannot be parsed in the mounted environment.
vi.mock('@/components/ui/icons', () => ({ Check: 'Check' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({ useOrgBoundary: () => boundary }));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: vi.fn(),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));
// Everything the validators need from the formatter, in the en-US shape the
// tests write values in.
vi.mock('@/lib/format', () => {
  const normalizeLocalizedNumber = (value: string) => {
    const normalized = value.trim().replaceAll(',', '');
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized) ? normalized : null;
  };
  return {
    formatPrefixedMoney: (amount: number) => `$${amount}`,
    formatPrefixedUsd: (amount: number) => `$${amount}`,
    formatNumber: String,
    formatList: (values: readonly string[]) => values.join(' and '),
    normalizeLocalizedNumber,
    parseLocalizedNumber: (value: string) => {
      const normalized = normalizeLocalizedNumber(value);
      if (normalized === null) {
        return null;
      }
      const parsed = Number(normalized);
      return Number.isFinite(parsed) ? parsed : null;
    },
  };
});

type RuleFixture = {
  kind: 'threshold' | 'anomaly';
  enabled: boolean;
  threshold: number | null;
  windowHours: number | null;
  multiplierBasisPoints: number | null;
  emailEnabled: boolean;
  pushEnabled: boolean;
  firing: boolean;
};

function thresholdRule(overrides: Partial<RuleFixture> = {}): RuleFixture {
  return {
    kind: 'threshold',
    enabled: true,
    threshold: 25,
    windowHours: 24,
    multiplierBasisPoints: null,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    ...overrides,
  };
}

function anomalyRule(overrides: Partial<RuleFixture> = {}): RuleFixture {
  return {
    kind: 'anomaly',
    enabled: true,
    threshold: null,
    windowHours: null,
    multiplierBasisPoints: 200,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    ...overrides,
  };
}

function settingsFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: 'personal',
    scopeName: 'Ada',
    canManage: true,
    pushCategoryEnabled: true,
    pushChannelBlocked: false,
    enabled: true,
    rules: [thresholdRule(), anomalyRule()],
    spend: {
      spend24hMicrodollars: 1_500_000,
      spend7dMicrodollars: 2_000_000,
      baselineHourlyMicrodollars: null,
    },
    ...overrides,
  };
}

async function mountScreen(organizationId?: string) {
  const view = await renderWithProviders(
    createElement(SpendAlertsScreen, organizationId == null ? {} : { organizationId })
  );
  return view;
}

function collectText(node: unknown): string[] {
  if (node == null || typeof node === 'boolean') {
    return [];
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

function texts(renderer: ReactTestRenderer): string[] {
  return collectText(renderer.toJSON());
}

function byType(renderer: ReactTestRenderer, nodeType: string): ReactTestInstance[] {
  return renderer.root.findAll(node => node.type === nodeType);
}

function switchByLabel(renderer: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return byType(renderer, 'Switch').find(node => node.props.accessibilityLabel === label);
}

/**
 * The Email or Push switches of both cards, in render order. Their label is the
 * channel composed with the card's alert kind, so the lookup matches the
 * channel substring and keeps the cards distinguishable.
 */
function channelSwitches(renderer: ReactTestRenderer, channelKey: string): ReactTestInstance[] {
  const channelLabel = i18n.t(channelKey);
  return byType(renderer, 'Switch').filter(node =>
    String(node.props.accessibilityLabel).includes(channelLabel)
  );
}

/** The row that stands in for the push switch when push is unavailable. */
function pushOffRow(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  const caption = i18n.t('spendAlerts.pushOffByCategory');
  return byType(renderer, 'Pressable').find(
    node => node.findAll(child => child.props.children === caption).length > 0
  );
}

function fieldByLabel(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  const field = byType(renderer, 'FormField').find(node => node.props.label === label);
  if (!field) {
    throw new Error(`FormField for ${label} not found`);
  }
  return field;
}

/** The scope group renders the owner row first, then the 24 h spend row. */
function kvRowByLabel(renderer: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return byType(renderer, 'KvRow').find(node => node.props.label === label);
}

function buttonByVariant(renderer: ReactTestRenderer, variant?: string): ReactTestInstance {
  const button = byType(renderer, 'Button').find(node => node.props.variant === variant);
  if (!button) {
    throw new Error(`Button for ${String(variant)} not found`);
  }
  return button;
}

function press(instance: ReactTestInstance | undefined): void {
  if (!instance) {
    throw new Error('pressable not found');
  }
  act(() => {
    (instance.props as { onPress: () => void }).onPress();
  });
}

function retry(instance: ReactTestInstance | undefined): void {
  if (!instance) {
    throw new Error('retry control not found');
  }
  act(() => {
    (instance.props as { onRetry: () => void }).onRetry();
  });
}

function toggle(instance: ReactTestInstance | undefined, value: boolean): void {
  if (!instance) {
    throw new Error('switch not found');
  }
  act(() => {
    (instance.props as { onValueChange: (value: boolean) => void }).onValueChange(value);
  });
}

function type(renderer: ReactTestRenderer, label: string, value: string): void {
  const field = fieldByLabel(renderer, label);
  act(() => {
    (field.props as { onChangeText: (value: string) => void }).onChangeText(value);
  });
}

const LIMIT = i18n.t('spendAlerts.limitLabel');
const MULTIPLIER = i18n.t('spendAlerts.multiplierLabel');

async function mountLoaded(overrides: Record<string, unknown> = {}) {
  getQueryFn.mockResolvedValue(settingsFixture(overrides));
  const view = await mountScreen();
  await waitFor(() => texts(view.renderer).includes(i18n.t('spendAlerts.subtitle')));
  return view;
}

/** A stored draft matching the default fixture, with the named fields changed. */
function restoredDraft(overrides: Partial<SpendAlertsFormDraft> = {}): SpendAlertsFormDraft {
  return {
    threshold: '25',
    multiplier: '2',
    enabled: true,
    thresholdEnabled: true,
    thresholdEmail: true,
    thresholdPush: false,
    windowOption: '24',
    anomalyEnabled: true,
    anomalyEmail: true,
    anomalyPush: false,
    ...overrides,
  };
}

/**
 * Mount the screen inside a harness that can re-render it in place.
 *
 * `renderWithProviders` returns no update path, so re-rendering the screen
 * directly would drop the Query provider the mount established (`No QueryClient
 * set`). The harness owns the state instead: a stored draft "lands" by bumping
 * `version`, which re-renders the same `SpendAlertsScreen` under the same
 * providers, and the mocked draft hook is read again on that render.
 */
async function mountScreenWithDraftLanding(organizationId?: string) {
  const box: { land: () => void } = { land: () => undefined };
  function Harness() {
    // The counter is never read: incrementing it is what re-renders the screen
    // under the same providers, one render after the draft lands.
    const [, setVersion] = useState(0);
    box.land = () => {
      act(() => {
        setVersion(current => current + 1);
      });
    };
    // No key: the same screen instance re-renders, so state the person already
    // built (typed text, touched flags) survives the landing. A remount would
    // silently reset it and make the untouched-edit rule untested.
    return createElement(SpendAlertsScreen, organizationId == null ? {} : { organizationId });
  }
  const view = await renderWithProviders(createElement(Harness));
  return { ...view, land: box.land };
}

beforeEach(() => {
  vi.clearAllMocks();
  boundary.organizationId = undefined;
  boundary.org = null;
  boundary.isResolving = false;
  formDraft.current.kind = 'ready';
  formDraft.current.value = null;
  saveMutationFn.mockResolvedValue(settingsFixture());
});

afterEach(() => {
  setSignOutActive(false);
});

describe('SpendAlertsScreen happy state', () => {
  it('renders the persisted values, the scope spend, and saves the draft', async () => {
    const { renderer } = await mountLoaded();

    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBe('25');
    expect(fieldByLabel(renderer, MULTIPLIER).props.defaultValue).toBe('2');
    expect(kvRowByLabel(renderer, i18n.t('spendAlerts.spend24h'))?.props.value).toBe('$1.5');
    // An amount stays copyable and in the monospace face.
    expect(kvRowByLabel(renderer, i18n.t('spendAlerts.spend24h'))?.props.selectable).toBe(true);
    expect(kvRowByLabel(renderer, i18n.t('spendAlerts.spend24h'))?.props.valueFace).toBe('mono');
    expect(switchByLabel(renderer, i18n.t('spendAlerts.sendAlerts'))?.props.value).toBe(true);
    expect(switchByLabel(renderer, i18n.t('spendAlerts.thresholdTitle'))?.props.value).toBe(true);
    expect(byType(renderer, 'SegmentedControl')[0]?.props.value).toBe('24');

    press(buttonByVariant(renderer));

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    expect(saveMutationFn.mock.calls[0]?.[0]).toEqual({
      enabled: true,
      rules: [
        {
          kind: 'threshold',
          enabled: true,
          threshold: 25,
          windowHours: 24,
          emailEnabled: true,
          pushEnabled: false,
        },
        {
          kind: 'anomaly',
          enabled: true,
          multiplierBasisPoints: 200,
          emailEnabled: true,
          pushEnabled: false,
        },
      ],
    });
    // The confirmation is a real Text node on the form, and the screen stays
    // put so it describes the values on screen: a sonner-native toast alone is
    // drawn outside the accessibility hierarchy, so assistive tech (and the
    // on-device digest) never sees it.
    await waitFor(
      () => byType(renderer, 'AccessibleStatus')[0]?.props.message === i18n.t('spendAlerts.saved')
    );
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.tone).toBe('status');
    // The inline status is the single announcement owner: the mutation must
    // not also announce through a toast, or one save speaks (and draws) the
    // confirmation twice.
    expect(announced.success).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();

    // A draft edit clears it: the message never describes superseded values.
    type(renderer, LIMIT, '30');
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();
  });

  it('writes the save response into the personal cache without refetching', async () => {
    const saved = settingsFixture({ scopeName: 'Ada Saved' });
    saveMutationFn.mockResolvedValue(saved);
    const { renderer, queryClient } = await mountLoaded();
    const callsBeforeSave = getQueryFn.mock.calls.length;
    const key = ['spendAlerts', 'get', {}];

    expect(queryClient.getQueryData(key)).toEqual(settingsFixture());

    type(renderer, LIMIT, '30');
    press(buttonByVariant(renderer));

    await waitFor(
      () => byType(renderer, 'AccessibleStatus')[0]?.props.message === i18n.t('spendAlerts.saved')
    );
    expect(queryClient.getQueryData(key)).toEqual(saved);
    expect(getQueryFn).toHaveBeenCalledTimes(callsBeforeSave);
  });

  it('ignores a superseded save response so it cannot overwrite a newer cache write', async () => {
    const first = Promise.withResolvers<Record<string, unknown>>();
    const second = Promise.withResolvers<Record<string, unknown>>();
    saveMutationFn.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const firstSaved = settingsFixture({ scopeName: 'First Saved' });
    const secondSaved = settingsFixture({ scopeName: 'Second Saved' });
    const { renderer, queryClient } = await mountLoaded();
    const key = ['spendAlerts', 'get', {}];

    press(buttonByVariant(renderer));
    toggle(channelSwitches(renderer, 'notifications.push')[0], true);
    await waitFor(() => saveMutationFn.mock.calls.length === 2);

    await act(async () => {
      second.resolve(secondSaved);
      await Promise.resolve();
    });
    await waitFor(
      () =>
        (queryClient.getQueryData(key) as { scopeName?: string } | undefined)?.scopeName ===
        'Second Saved'
    );
    expect(queryClient.getQueryData(key)).toEqual(secondSaved);
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();

    await act(async () => {
      first.resolve(firstSaved);
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(queryClient.getQueryData(key)).toEqual(secondSaved);
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();
  });

  it('ignores a save that settles after an account switch', async () => {
    const pending = Promise.withResolvers<Record<string, unknown>>();
    saveMutationFn.mockReturnValueOnce(pending.promise);
    const { renderer, queryClient } = await mountLoaded();
    const key = ['spendAlerts', 'get', {}];
    const initial = settingsFixture();

    press(buttonByVariant(renderer));
    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    bumpAuthEpoch();
    await act(async () => {
      pending.resolve(settingsFixture({ scopeName: 'Previous Account' }));
      await Promise.resolve();
    });

    expect(queryClient.getQueryData(key)).toEqual(initial);
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();
  });

  it('ignores a save that settles after sign-out starts', async () => {
    const pending = Promise.withResolvers<Record<string, unknown>>();
    saveMutationFn.mockReturnValueOnce(pending.promise);
    const { renderer, queryClient } = await mountLoaded();
    const key = ['spendAlerts', 'get', {}];
    const initial = settingsFixture();

    press(buttonByVariant(renderer));
    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    setSignOutActive(true);
    await act(async () => {
      pending.resolve(settingsFixture({ scopeName: 'Previous Account' }));
      await Promise.resolve();
    });

    expect(queryClient.getQueryData(key)).toEqual(initial);
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();
  });

  it('updates only the saved organization scope and leaves the personal cache isolated', async () => {
    boundary.organizationId = 'org-1';
    boundary.org = { organizationId: 'org-1' };
    const personal = settingsFixture({ scopeName: 'Personal Saved' });
    const orgSaved = settingsFixture({ scope: 'organization', scopeName: 'Acme Saved' });
    getQueryFn.mockResolvedValue(
      settingsFixture({ scope: 'organization', scopeName: 'Acme Corp' })
    );
    saveMutationFn.mockResolvedValue(orgSaved);

    const { renderer, queryClient } = await mountScreen('org-1');
    await waitFor(() => texts(renderer).includes(i18n.t('spendAlerts.subtitle')));
    act(() => {
      queryClient.setQueryData(['spendAlerts', 'get', {}], personal);
    });
    const callsBeforeSave = getQueryFn.mock.calls.length;
    const orgKey = ['spendAlerts', 'get', { organizationId: 'org-1' }];

    type(renderer, LIMIT, '30');
    press(buttonByVariant(renderer));

    await waitFor(
      () => byType(renderer, 'AccessibleStatus')[0]?.props.message === i18n.t('spendAlerts.saved')
    );
    expect(queryClient.getQueryData(orgKey)).toEqual(orgSaved);
    expect(queryClient.getQueryData(['spendAlerts', 'get', {}])).toEqual(personal);
    expect(getQueryFn).toHaveBeenCalledTimes(callsBeforeSave);
    expect(
      queryClient
        .getQueryCache()
        .findAll({ queryKey: ['spendAlerts', 'get'] })
        .map(query => query.queryKey)
    ).toEqual(expect.arrayContaining([orgKey, ['spendAlerts', 'get', {}]]));
    expect(queryClient.getQueryCache().findAll({ queryKey: ['spendAlerts', 'get'] })).toHaveLength(
      2
    );
  });

  it('labels each channel switch with its alert kind so the two cards stay distinct', async () => {
    const { renderer } = await mountLoaded();

    const labels = byType(renderer, 'Switch').map(node => String(node.props.accessibilityLabel));
    expect(labels).toContain(
      formatList([i18n.t('spendAlerts.thresholdTitle'), i18n.t('common.email')], i18n.language)
    );
    expect(labels).toContain(
      formatList(
        [i18n.t('spendAlerts.thresholdTitle'), i18n.t('notifications.push')],
        i18n.language
      )
    );
    expect(labels).toContain(
      formatList([i18n.t('spendAlerts.anomalyTitle'), i18n.t('common.email')], i18n.language)
    );
    expect(labels).toContain(
      formatList([i18n.t('spendAlerts.anomalyTitle'), i18n.t('notifications.push')], i18n.language)
    );
    // The OS hierarchy does not group a switch with its card, so no two controls
    // may share a label.
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('shows no confirmation before the first save', async () => {
    const { renderer } = await mountLoaded();

    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();
  });

  it('shows the spend summary empty copy when the scope has no spend', async () => {
    const { renderer } = await mountLoaded({
      spend: { spend24hMicrodollars: 0, spend7dMicrodollars: 0, baselineHourlyMicrodollars: null },
    });

    expect(kvRowByLabel(renderer, i18n.t('spendAlerts.spend24h'))?.props.value).toBe(
      i18n.t('spendAlerts.noSpend')
    );
    // The row keeps the Account row's one-line height: the placeholder is not
    // selectable (a selectable value drops the row's line clamp) and paints in
    // the sans face.
    expect(kvRowByLabel(renderer, i18n.t('spendAlerts.spend24h'))?.props.selectable).toBe(false);
    expect(kvRowByLabel(renderer, i18n.t('spendAlerts.spend24h'))?.props.valueFace).toBe('text');
  });
});

describe('SpendAlertsScreen scope line', () => {
  it('names the personal scope with the caller name above the spend row', async () => {
    const { renderer } = await mountLoaded();

    const rows = byType(renderer, 'KvRow');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.props.label).toBe(i18n.t('preferences.account'));
    expect(rows[0]?.props.value).toBe('Ada');
    expect(rows[1]?.props.label).toBe(i18n.t('spendAlerts.spend24h'));
  });

  it('names an organization scope with the organization name', async () => {
    boundary.org = { organizationId: 'org-1' };
    getQueryFn.mockResolvedValue(
      settingsFixture({ scope: 'organization', scopeName: 'Acme Corp' })
    );

    const { renderer } = await mountScreen('org-1');
    await waitFor(() => byType(renderer, 'KvRow').length === 2);

    expect(byType(renderer, 'KvRow')[0]?.props.label).toBe(i18n.t('common.organization'));
    expect(byType(renderer, 'KvRow')[0]?.props.value).toBe('Acme Corp');
  });

  it('keeps the scope line while the master switch is off, so the owner is still named', async () => {
    const { renderer } = await mountLoaded({ enabled: false });

    expect(kvRowByLabel(renderer, i18n.t('preferences.account'))?.props.value).toBe('Ada');
  });
});

describe('SpendAlertsScreen rule descriptions', () => {
  it('says what each rule measures on this scope', async () => {
    const { renderer } = await mountLoaded();

    // The copy the two cards render, pinned: a reader must be able to tell that
    // the threshold measures this scope's rolling spend over the chosen window
    // and the anomaly measures this scope's hourly rate against its own p95.
    expect(i18n.t('spendAlerts.thresholdSubtitle')).toBe(
      "This scope's rolling spend over the chosen window crosses your limit"
    );
    expect(i18n.t('spendAlerts.anomalySubtitle')).toBe(
      "This scope's hourly rate is far above its own p95 baseline"
    );
    const copy = texts(renderer);
    expect(copy).toContain(i18n.t('spendAlerts.thresholdSubtitle'));
    expect(copy).toContain(i18n.t('spendAlerts.anomalySubtitle'));
    // The panel subtitle says the alert watches this scope's own spend.
    expect(i18n.t('spendAlerts.subtitle')).toContain("this scope's own spend");
  });
});

describe('SpendAlertsScreen foreground refresh', () => {
  it('refreshes the spend-alerts query with the tRPC-nested key prefix', async () => {
    await mountLoaded();

    // The stored key is `[['spendAlerts','get'], …]`; the flat `['spendAlerts']`
    // form compares a string against the first element's array and never
    // matches, so the refresh would be a silent no-op.
    expect(vi.mocked(useRouteForegroundRefresh)).toHaveBeenCalledWith([[['spendAlerts']]]);
  });

  it('rebases a clean form onto a newer server payload', async () => {
    const { renderer, queryClient } = await mountLoaded();

    act(() => {
      queryClient.setQueryData(
        ['spendAlerts', 'get', {}],
        settingsFixture({
          rules: [
            thresholdRule({
              threshold: 50,
              windowHours: 168,
              emailEnabled: false,
              pushEnabled: true,
            }),
            anomalyRule({
              multiplierBasisPoints: 350,
              emailEnabled: false,
              pushEnabled: true,
            }),
          ],
        })
      );
    });

    await waitFor(() => fieldByLabel(renderer, LIMIT).props.defaultValue === '50');
    expect(fieldByLabel(renderer, MULTIPLIER).props.defaultValue).toBe('3.5');
    expect(byType(renderer, 'SegmentedControl')[0]?.props.value).toBe('168');
    expect(channelSwitches(renderer, i18n.t('common.email'))[0]?.props.value).toBe(false);
    expect(channelSwitches(renderer, i18n.t('notifications.push'))[0]?.props.value).toBe(true);

    press(buttonByVariant(renderer));
    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    expect(saveMutationFn.mock.calls[0]?.[0]).toMatchObject({
      rules: [
        expect.objectContaining({
          kind: 'threshold',
          threshold: 50,
          windowHours: 168,
          emailEnabled: false,
          pushEnabled: true,
        }),
        expect.objectContaining({
          kind: 'anomaly',
          multiplierBasisPoints: 350,
          emailEnabled: false,
          pushEnabled: true,
        }),
      ],
    });
  });

  it('keeps local edits when a newer server payload arrives', async () => {
    const { renderer, queryClient } = await mountLoaded();

    type(renderer, LIMIT, '40');
    toggle(channelSwitches(renderer, i18n.t('common.email'))[0], false);

    act(() => {
      queryClient.setQueryData(
        ['spendAlerts', 'get', {}],
        settingsFixture({
          rules: [
            thresholdRule({
              threshold: 99,
              windowHours: 720,
              emailEnabled: true,
              pushEnabled: true,
            }),
            anomalyRule({ multiplierBasisPoints: 500, emailEnabled: true }),
          ],
        })
      );
    });

    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBe('40');
    expect(fieldByLabel(renderer, MULTIPLIER).props.defaultValue).toBe('2');
    expect(byType(renderer, 'SegmentedControl')[0]?.props.value).toBe('24');
    expect(channelSwitches(renderer, i18n.t('common.email'))[0]?.props.value).toBe(false);

    press(buttonByVariant(renderer));
    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    expect(saveMutationFn.mock.calls[0]?.[0]).toMatchObject({
      rules: [
        expect.objectContaining({
          kind: 'threshold',
          threshold: 40,
          windowHours: 24,
          emailEnabled: false,
        }),
        expect.objectContaining({ kind: 'anomaly', multiplierBasisPoints: 200 }),
      ],
    });
  });

  it('rebases a clean form again after a save clears its restored draft', async () => {
    formDraft.current.value = restoredDraft({ threshold: '99' });
    const { renderer, queryClient } = await mountLoaded();

    type(renderer, LIMIT, '40');
    press(buttonByVariant(renderer));
    await waitFor(() => formDraft.clear.mock.calls.length === 1);

    act(() => {
      queryClient.setQueryData(
        ['spendAlerts', 'get', {}],
        settingsFixture({
          rules: [thresholdRule({ threshold: 50 }), anomalyRule()],
        })
      );
    });

    await waitFor(() => fieldByLabel(renderer, LIMIT).props.defaultValue === '50');
    expect(fieldByLabel(renderer, MULTIPLIER).props.defaultValue).toBe('2');
  });

  it('keeps the form and confirmation when the save response matches the posted values', async () => {
    saveMutationFn.mockResolvedValue(
      settingsFixture({
        rules: [thresholdRule({ threshold: 40 }), anomalyRule({ multiplierBasisPoints: 250 })],
      })
    );
    const { renderer } = await mountLoaded();

    type(renderer, LIMIT, '40.0');
    type(renderer, MULTIPLIER, '2.50');
    press(buttonByVariant(renderer));

    await waitFor(
      () => byType(renderer, 'AccessibleStatus')[0]?.props.message === i18n.t('spendAlerts.saved')
    );
    await act(async () => {
      await Promise.resolve();
    });

    // The save's own cache write is not a foreground refresh: the raw field
    // text stays put and the confirmation still describes what is on screen.
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBe(
      i18n.t('spendAlerts.saved')
    );
    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBe('40.0');
    expect(fieldByLabel(renderer, MULTIPLIER).props.defaultValue).toBe('2.50');
  });

  it('keeps a cleared field and the confirmation when a disabled rule serializes its fallback', async () => {
    saveMutationFn.mockResolvedValue(
      settingsFixture({ rules: [thresholdRule({ enabled: false }), anomalyRule()] })
    );
    const { renderer } = await mountLoaded();

    type(renderer, LIMIT, '');
    toggle(switchByLabel(renderer, i18n.t('spendAlerts.thresholdTitle')), false);
    press(buttonByVariant(renderer));

    await waitFor(
      () => byType(renderer, 'AccessibleStatus')[0]?.props.message === i18n.t('spendAlerts.saved')
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBe(
      i18n.t('spendAlerts.saved')
    );
    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBeUndefined();
  });

  it('clears the saved confirmation when a foreground refresh swaps the values', async () => {
    const { renderer, queryClient } = await mountLoaded();

    press(buttonByVariant(renderer));
    await waitFor(
      () => byType(renderer, 'AccessibleStatus')[0]?.props.message === i18n.t('spendAlerts.saved')
    );

    act(() => {
      queryClient.setQueryData(
        ['spendAlerts', 'get', {}],
        settingsFixture({
          rules: [thresholdRule({ threshold: 50 }), anomalyRule()],
        })
      );
    });

    await waitFor(() => fieldByLabel(renderer, LIMIT).props.defaultValue === '50');
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();
  });
});

describe('SpendAlertsScreen retryable states', () => {
  it('renders the load error with a retry and fills the form in place after it clears', async () => {
    getQueryFn.mockRejectedValue(new Error('offline'));
    const { renderer } = await mountScreen();

    await waitFor(() => byType(renderer, 'QueryError').length === 1);
    const error = byType(renderer, 'QueryError')[0];
    expect(error?.props.message).toBe(i18n.t('spendAlerts.loadError'));
    expect(typeof error?.props.onRetry).toBe('function');
    expect(byType(renderer, 'Skeleton')).toHaveLength(0);

    getQueryFn.mockResolvedValue(settingsFixture());
    retry(error);

    await waitFor(() => byType(renderer, 'FormField').length === 2);
    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBe('25');
  });

  it('keeps the draft and retries after a failed save', async () => {
    const { renderer } = await mountLoaded();
    saveMutationFn.mockRejectedValue(new Error('boom'));

    type(renderer, LIMIT, '30');
    press(buttonByVariant(renderer));

    await waitFor(() => byType(renderer, 'AccessibleStatus')[0]?.props.message != null);
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBe(
      i18n.t('spendAlerts.saveError')
    );

    const retryButton = buttonByVariant(renderer, 'outline');
    expect(retryButton.props.accessibilityLabel).toBe('Retry');

    saveMutationFn.mockResolvedValue(settingsFixture());
    press(retryButton);

    await waitFor(() => saveMutationFn.mock.calls.length === 2);
    const retried = saveMutationFn.mock.calls[1]?.[0] as { rules: { threshold: number }[] };
    expect(retried.rules[0]?.threshold).toBe(30);
  });

  it('disables Retry when an edit leaves the draft unsubmittable', async () => {
    const { renderer } = await mountLoaded();
    saveMutationFn.mockRejectedValue(new Error('boom'));

    type(renderer, LIMIT, '30');
    press(buttonByVariant(renderer));

    await waitFor(() => byType(renderer, 'AccessibleStatus')[0]?.props.message != null);
    expect(buttonByVariant(renderer, 'outline').props.disabled).toBe(false);

    // The edit revalidates but keeps the failure showing. Retry posts whatever
    // is on screen, so it must not stay tappable for a draft `onSave` would
    // refuse to send: an enabled-looking control that does nothing.
    type(renderer, LIMIT, '0');
    expect(buttonByVariant(renderer, 'outline').props.disabled).toBe(true);

    type(renderer, LIMIT, '40');
    expect(buttonByVariant(renderer, 'outline').props.disabled).toBe(false);
  });
});

describe('SpendAlertsScreen non-retryable states', () => {
  it('renders permission denial for an organization scope the viewer cannot manage', async () => {
    boundary.org = { organizationId: 'org-1' };
    getQueryFn.mockResolvedValue(
      settingsFixture({ scope: 'organization', canManage: false, enabled: undefined })
    );

    const { renderer } = await mountScreen('org-1');

    await waitFor(() => byType(renderer, 'PermissionDenied').length === 1);
    // The header owns the way out, so the state must not repeat a Back action.
    expect(byType(renderer, 'ScreenHeader')[0]?.props.title).toBe(
      i18n.t('notifications.channel.spend')
    );
    expect(byType(renderer, 'PermissionDenied')[0]?.props.showBack).toBe(false);
    expect(byType(renderer, 'Button')).toHaveLength(0);
    expect(byType(renderer, 'Switch')).toHaveLength(0);
    expect(byType(renderer, 'FormField')).toHaveLength(0);
  });

  it('disables Save and wires the inline error for an out-of-range limit', async () => {
    const { renderer } = await mountLoaded();

    expect(fieldByLabel(renderer, LIMIT).props.validate).toBe(thresholdError);
    expect((fieldByLabel(renderer, LIMIT).props.validate as (value: string) => string)('0')).toBe(
      i18n.t('organization.lowBalanceAlert.thresholdError')
    );

    type(renderer, LIMIT, '0');

    expect(buttonByVariant(renderer).props.disabled).toBe(true);
    type(renderer, LIMIT, '40');
    expect(buttonByVariant(renderer).props.disabled).toBe(false);
  });
});

describe('SpendAlertsScreen with an alert kind switched off', () => {
  it('lets Save pass with a blank limit once the threshold kind is off', async () => {
    const { renderer } = await mountLoaded();

    type(renderer, LIMIT, '');
    expect(buttonByVariant(renderer).props.disabled).toBe(true);

    toggle(switchByLabel(renderer, i18n.t('spendAlerts.thresholdTitle')), false);

    // A switched-off kind stops validating its field and stops gating Save.
    expect(fieldByLabel(renderer, LIMIT).props.validate).toBeUndefined();
    expect(buttonByVariant(renderer).props.disabled).toBe(false);

    press(buttonByVariant(renderer));

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    const input = saveMutationFn.mock.calls[0]?.[0] as {
      rules: { kind: string; enabled: boolean; threshold: number }[];
    };
    const savedThreshold = input.rules.find(rule => rule.kind === 'threshold');
    expect(savedThreshold?.enabled).toBe(false);
    // The wire still needs a positive limit for the kind: the stand-in fills in.
    expect(savedThreshold?.threshold).toBeGreaterThan(0);
  });

  it('lets Save pass with a blank multiplier once the anomaly kind is off', async () => {
    const { renderer } = await mountLoaded();

    type(renderer, MULTIPLIER, '');
    expect(buttonByVariant(renderer).props.disabled).toBe(true);

    toggle(switchByLabel(renderer, i18n.t('spendAlerts.anomalyTitle')), false);

    expect(fieldByLabel(renderer, MULTIPLIER).props.validate).toBeUndefined();
    expect(buttonByVariant(renderer).props.disabled).toBe(false);

    press(buttonByVariant(renderer));

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    const input = saveMutationFn.mock.calls[0]?.[0] as {
      rules: { kind: string; enabled: boolean; multiplierBasisPoints: number }[];
    };
    const anomaly = input.rules.find(rule => rule.kind === 'anomaly');
    expect(anomaly?.enabled).toBe(false);
    expect(anomaly?.multiplierBasisPoints).toBeGreaterThanOrEqual(100);
  });

  it('keeps a valid typed limit when the threshold kind is switched off', async () => {
    const { renderer } = await mountLoaded();

    type(renderer, LIMIT, '30');
    toggle(switchByLabel(renderer, i18n.t('spendAlerts.thresholdTitle')), false);
    press(buttonByVariant(renderer));

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    const input = saveMutationFn.mock.calls[0]?.[0] as { rules: { threshold: number }[] };
    expect(input.rules[0]?.threshold).toBe(30);
  });
});

describe('SpendAlertsScreen off state', () => {
  it('shows the master switch as the only call to action while alerts are off', async () => {
    const { renderer } = await mountLoaded({ enabled: false });

    expect(byType(renderer, 'Button')).toHaveLength(0);
    expect(byType(renderer, 'FormField')).toHaveLength(0);
    expect(byType(renderer, 'Switch')).toHaveLength(1);

    toggle(switchByLabel(renderer, i18n.t('spendAlerts.sendAlerts')), true);

    expect(byType(renderer, 'FormField')).toHaveLength(2);
    expect(byType(renderer, 'Button')).toHaveLength(1);
  });

  it('keeps Save with the switch when it is turned off, so the disable can be posted', async () => {
    const { renderer } = await mountLoaded();

    toggle(switchByLabel(renderer, i18n.t('spendAlerts.sendAlerts')), false);

    expect(byType(renderer, 'FormField')).toHaveLength(0);

    const saveButton = buttonByVariant(renderer);
    expect(saveButton.props.disabled).toBe(false);
    press(saveButton);

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    expect(saveMutationFn.mock.calls[0]?.[0]).toMatchObject({ enabled: false });
  });

  it('keeps the saved confirmation after a disable save lands', async () => {
    const { renderer, queryClient } = await mountLoaded();

    toggle(switchByLabel(renderer, i18n.t('spendAlerts.sendAlerts')), false);
    press(buttonByVariant(renderer));

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    await waitFor(
      () => byType(renderer, 'AccessibleStatus')[0]?.props.message === i18n.t('spendAlerts.saved')
    );

    // The save's own refetch lands with the stored value now false, so the
    // draft no longer differs and the off branch is the only branch left. The
    // confirmation must survive that: a disable-save is a supported flow, so it
    // gets the same stable 'settings saved' line as the enable path.
    act(() => {
      queryClient.setQueryData(['spendAlerts', 'get', {}], settingsFixture({ enabled: false }));
    });

    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBe(
      i18n.t('spendAlerts.saved')
    );
    expect(byType(renderer, 'Button')).toHaveLength(1);

    // A draft edit clears it again, so the message never outlives its values.
    toggle(switchByLabel(renderer, i18n.t('spendAlerts.sendAlerts')), true);
    expect(byType(renderer, 'AccessibleStatus')[0]?.props.message).toBeNull();
  });
});

describe('SpendAlertsScreen master switch over an invalid hidden field', () => {
  it('lets Save pass when the switch hides an invalid limit, keeping the stored value', async () => {
    const { renderer } = await mountLoaded();

    // A blank, enabled limit disables Save while its card is on screen.
    type(renderer, LIMIT, '');
    expect(buttonByVariant(renderer).props.disabled).toBe(true);

    toggle(switchByLabel(renderer, i18n.t('spendAlerts.sendAlerts')), false);

    // The rule cards are gone, so no hidden field can gate Save any more.
    expect(byType(renderer, 'FormField')).toHaveLength(0);
    expect(buttonByVariant(renderer).props.disabled).toBe(false);

    press(buttonByVariant(renderer));

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    const input = saveMutationFn.mock.calls[0]?.[0] as {
      enabled: boolean;
      rules: { kind: string; threshold?: number; multiplierBasisPoints?: number }[];
    };
    expect(input.enabled).toBe(false);
    // The unusable hidden limit falls back to the last saved value, so turning
    // the feature off does not clobber the configured threshold.
    expect(input.rules.find(rule => rule.kind === 'threshold')?.threshold).toBe(25);
    expect(input.rules.find(rule => rule.kind === 'anomaly')?.multiplierBasisPoints).toBe(200);
  });
});

describe('SpendAlertsScreen push agreement', () => {
  it('saves the rule and the caller category when a push channel is turned on', async () => {
    const { renderer } = await mountLoaded();

    // [0] threshold push, [1] anomaly push
    toggle(channelSwitches(renderer, i18n.t('notifications.push'))[0], true);

    await waitFor(() => saveMutationFn.mock.calls.length === 1);
    const input = saveMutationFn.mock.calls[0]?.[0] as {
      rules: { kind: string; pushEnabled: boolean }[];
    };
    expect(input.rules).toContainEqual(
      expect.objectContaining({ kind: 'threshold', pushEnabled: true })
    );
    expect(input.rules).toContainEqual(
      expect.objectContaining({ kind: 'anomaly', pushEnabled: false })
    );
  });

  it('points the push row at Notifications when the category is off', async () => {
    const { renderer } = await mountLoaded({ pushCategoryEnabled: false });

    expect(texts(renderer)).toContain(i18n.t('spendAlerts.pushOffByCategory'));
    expect(channelSwitches(renderer, i18n.t('notifications.push'))).toHaveLength(0);
    expect(channelSwitches(renderer, i18n.t('common.email'))).toHaveLength(2);

    press(pushOffRow(renderer));

    expect(router.push).toHaveBeenCalledWith('/(app)/notifications');
  });

  it('points the push row at Notifications when the viewer has no device', async () => {
    const { renderer } = await mountLoaded({ pushChannelBlocked: true });

    expect(channelSwitches(renderer, i18n.t('notifications.push'))).toHaveLength(0);
    expect(pushOffRow(renderer)).toBeDefined();
  });

  it('carries the store touch target on the off-category push row itself', async () => {
    const { renderer } = await mountLoaded({ pushCategoryEnabled: false });

    // With the category off, each rule card swaps its push switch for a
    // RowFrame aimed at Notifications. The row's own node carries the target,
    // so no `hitSlop` band reaches across the Email switch above it.
    const caption = i18n.t('spendAlerts.pushOffByCategory');
    const rows = byType(renderer, 'Pressable').filter(
      node => node.findAll(child => child.props.children === caption).length > 0
    );
    expect(rows).toHaveLength(2);

    // The audit reads the control's laid-out node and `hitSlop` never widens
    // it, so assert the box the installed Tailwind and react-native-css
    // compilers emit for the classes, not a hand-written utility map.
    const frames = await Promise.all(
      rows.map(row => compiledLengthDp(row.props.className as string, 'minHeight'))
    );
    for (const [index, row] of rows.entries()) {
      expect(row.props.hitSlop).toBeUndefined();
      expect(frames[index]).toBeGreaterThanOrEqual(MIN_TAP_TARGET_DP);
      expect(frames[index]).toBeGreaterThanOrEqual(TOUCH_TARGET_DP);
    }
  });
});

describe('SpendAlertsScreen restored draft', () => {
  /** Mount through the landing harness and wait for the stored row to paint. */
  async function mountLoadedWithLanding() {
    getQueryFn.mockResolvedValue(settingsFixture());
    const view = await mountScreenWithDraftLanding();
    await waitFor(() => texts(view.renderer).includes(i18n.t('spendAlerts.subtitle')));
    return view;
  }

  it('seeds the fields and switches from a draft that lands after the stored row', async () => {
    const { renderer, land } = await mountLoadedWithLanding();

    // The stored row paints first: the draft has not answered yet.
    expect(formDraft.useFormDraft).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', entityKey: 'spend-alerts-form:personal' })
    );
    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBe('25');
    expect(byType(renderer, 'SegmentedControl')[0]?.props.value).toBe('24');

    formDraft.current.value = restoredDraft({
      threshold: '99',
      multiplier: '3.5',
      windowOption: '168',
      thresholdEmail: false,
    });
    land();

    // The uncontrolled fields re-read `defaultValue` because the field block
    // remounted, and the state-driven controls carry the restored values.
    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBe('99');
    expect(fieldByLabel(renderer, MULTIPLIER).props.defaultValue).toBe('3.5');
    expect(byType(renderer, 'SegmentedControl')[0]?.props.value).toBe('168');
    expect(channelSwitches(renderer, i18n.t('common.email'))[0]?.props.value).toBe(false);
  });

  it('keeps a value the person typed before the draft landed', async () => {
    const { renderer, land } = await mountLoadedWithLanding();

    type(renderer, LIMIT, '40');
    expect(formDraft.save).toHaveBeenLastCalledWith(expect.objectContaining({ threshold: '40' }));

    formDraft.current.value = restoredDraft({
      threshold: '99',
      windowOption: '720',
      thresholdEmail: false,
    });
    land();

    // The person's own edit wins, and no restored value reaches the rest of
    // the form either: the draft is applied only while the form is untouched.
    expect(fieldByLabel(renderer, LIMIT).props.defaultValue).toBe('40');
    expect(byType(renderer, 'SegmentedControl')[0]?.props.value).toBe('24');
    expect(channelSwitches(renderer, i18n.t('common.email'))[0]?.props.value).toBe(true);
  });

  it('writes an edit made before the stored draft settles', async () => {
    // The load window: the store has not answered, so the form shows the stored
    // row. An edit there still reaches the store — the hook writes through
    // instead of dropping the write until the draft answers.
    formDraft.current.kind = 'loading';
    const { renderer } = await mountLoaded();

    type(renderer, LIMIT, '40');

    expect(formDraft.save).toHaveBeenLastCalledWith(expect.objectContaining({ threshold: '40' }));
  });

  it('clears the stored draft when a save settles before the draft answers', async () => {
    formDraft.current.kind = 'loading';
    const { renderer } = await mountLoaded();

    type(renderer, LIMIT, '30');
    press(buttonByVariant(renderer));

    await waitFor(() => formDraft.clear.mock.calls.length === 1);
    expect(formDraft.clear).toHaveBeenCalledTimes(1);
  });

  it('saves the whole draft on an edit and clears it when the save lands', async () => {
    const { renderer } = await mountLoaded();

    toggle(switchByLabel(renderer, i18n.t('spendAlerts.sendAlerts')), false);
    expect(formDraft.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: false,
        threshold: '25',
        multiplier: '2',
        windowOption: '24',
      })
    );

    press(buttonByVariant(renderer));

    await waitFor(() => formDraft.clear.mock.calls.length === 1);
    expect(formDraft.clear).toHaveBeenCalledTimes(1);
  });

  it('keeps an edit typed while the save was in flight', async () => {
    // The save answers late, so the person types again before it lands. The
    // request only holds the earlier values, and dropping the draft on its
    // success would throw the newer text away. The saved confirmation proves
    // the request settled, so the assertion below is not a race with it.
    const pendingSave = Promise.withResolvers<Record<string, unknown>>();
    saveMutationFn.mockReturnValueOnce(pendingSave.promise);
    const { renderer } = await mountLoaded();

    type(renderer, LIMIT, '40');
    press(buttonByVariant(renderer));
    type(renderer, LIMIT, '55');

    pendingSave.resolve(settingsFixture());
    // Let the mutation settle and flush its own success path before asserting:
    // the request itself is the proof, not a paint.
    await act(async () => {
      await pendingSave.promise;
    });
    await waitFor(() => saveMutationFn.mock.calls.length === 1);

    expect(formDraft.clear).not.toHaveBeenCalled();
  });
});

describe('SpendAlertsScreen settings search', () => {
  const SPEND_SOURCES = NOTIFICATION_SETTINGS_SOURCES.filter(
    source => source.path === '/(app)/(tabs)/(3_profile)/spend-alerts'
  );
  const INDEXED_IDS = SPEND_SOURCES.flatMap(source => source.settings.map(item => item.id));
  const INDEXED_LABELS = new Set<string>(
    SPEND_SOURCES.flatMap(source => source.settings.map(item => i18n.t(item.label)))
  );

  // The test renderer types host props as `unknown`; these name the props the
  // mocked settings-search wrappers receive.
  type MockSettingsTargetProps = { item: { id: string } };
  type MockSettingsScrollProps = { settingsTarget?: string };

  function targetIds(renderer: ReactTestRenderer): string[] {
    return byType(renderer, 'SettingsTarget').map(target => {
      const props = target.props as MockSettingsTargetProps;
      return props.item.id;
    });
  }

  /** The target the scroll surface hands to the real `SettingsTarget` context. */
  function scrollTarget(renderer: ReactTestRenderer): string | undefined {
    const surface = byType(renderer, 'SettingsSearchScrollView')[0];
    return (surface?.props as MockSettingsScrollProps | undefined)?.settingsTarget;
  }

  it('indexes the personal spend screen and only it', () => {
    expect(SPEND_SOURCES.length).toBeGreaterThan(0);
    for (const source of SPEND_SOURCES) {
      expect(source.path).toBe('/(app)/(tabs)/(3_profile)/spend-alerts');
      expect(source.settings.length).toBeGreaterThan(0);
    }
    expect(new Set(INDEXED_IDS).size).toBe(INDEXED_IDS.length);
  });

  it('registers a target for every indexed spend setting', async () => {
    const { renderer } = await mountLoaded();

    const rendered = new Set(targetIds(renderer));
    expect(INDEXED_IDS.filter(id => !rendered.has(id))).toEqual([]);
  });

  it('targets the push row in both of its presentations', async () => {
    // With push deliverable the row is a switch.
    const { renderer } = await mountLoaded();
    expect(targetIds(renderer)).toContain(SPEND_ALERT_THRESHOLD_SETTINGS.push.id);
    expect(targetIds(renderer)).toContain(SPEND_ALERT_ANOMALY_SETTINGS.push.id);

    // While the category or device cannot deliver, the row is the link to
    // Notifications; the result must still land on it.
    const off = await mountLoaded({ pushCategoryEnabled: false });
    expect(pushOffRow(off.renderer)).toBeDefined();
    expect(targetIds(off.renderer)).toContain(SPEND_ALERT_THRESHOLD_SETTINGS.push.id);
    expect(targetIds(off.renderer)).toContain(SPEND_ALERT_ANOMALY_SETTINGS.push.id);
  });

  it('names the rule rows and the editable fields with the index labels', async () => {
    const { renderer } = await mountLoaded();
    const rendered = texts(renderer);

    // The card titles and the window choice list carry the definitions' labels.
    expect(rendered).toContain(i18n.t(SPEND_ALERT_THRESHOLD_SETTINGS.enabled.label));
    expect(rendered).toContain(i18n.t(SPEND_ALERT_THRESHOLD_SETTINGS.window.label));
    // Both rules carry the channel definitions' label, so one definition per
    // channel names every row and its search result.
    expect(
      rendered.filter(value => value === i18n.t(SPEND_ALERT_THRESHOLD_SETTINGS.email.label))
    ).toHaveLength(2);
    expect(
      rendered.filter(value => value === i18n.t(SPEND_ALERT_ANOMALY_SETTINGS.email.label))
    ).toHaveLength(2);

    // Both editable fields read their label from the index, so a result and the
    // field it reveals say the same thing.
    const fieldLabels = byType(renderer, 'FormField').map(node => String(node.props.label));
    expect(fieldLabels).toHaveLength(2);
    expect(fieldLabels).toEqual(expect.arrayContaining([LIMIT, MULTIPLIER]));
    for (const label of fieldLabels) {
      expect(INDEXED_LABELS.has(label)).toBe(true);
    }
  });

  it.each([SPEND_ALERT_THRESHOLD_SETTINGS.limit, SPEND_ALERT_ANOMALY_SETTINGS.multiplier])(
    'keeps the $id rule target exact while its card is on screen',
    async setting => {
      getQueryFn.mockResolvedValue(settingsFixture());
      const view = await renderWithProviders(
        createElement(SpendAlertsScreen, { settingsTarget: setting.id })
      );
      await waitFor(() => texts(view.renderer).includes(i18n.t('spendAlerts.subtitle')));

      expect(scrollTarget(view.renderer)).toBe(setting.id);
      expect(targetIds(view.renderer)).toContain(setting.id);
    }
  );

  it('reveals the master switch for a hidden rule target, without switching it on', async () => {
    getQueryFn.mockResolvedValue(settingsFixture({ enabled: false }));
    const target = SPEND_ALERT_THRESHOLD_SETTINGS.limit.id;
    const view = await renderWithProviders(
      createElement(SpendAlertsScreen, { settingsTarget: target })
    );
    await waitFor(() => texts(view.renderer).includes(i18n.t('spendAlerts.subtitle')));

    // The rule cards — and the field the result names — are not on screen, so
    // the reveal names the switch that brings them back instead of nothing.
    expect(byType(view.renderer, 'FormField')).toHaveLength(0);
    expect(scrollTarget(view.renderer)).toBe(SPEND_ALERT_MASTER_SETTING.id);

    // The switch is only revealed: the screen must not turn alerts on for the
    // person, and nothing is saved behind their back.
    const master = switchByLabel(view.renderer, i18n.t(SPEND_ALERT_MASTER_SETTING.label));
    expect(master?.props.value).toBe(false);
    expect(saveMutationFn).not.toHaveBeenCalled();

    // Once the person turns it on, the routed target lands on the field exactly.
    toggle(master, true);
    expect(scrollTarget(view.renderer)).toBe(target);
    expect(targetIds(view.renderer)).toContain(target);
  });

  it('forwards the route target to the scroll surface', async () => {
    getQueryFn.mockResolvedValue(settingsFixture());
    const view = await renderWithProviders(
      createElement(SpendAlertsScreen, {
        settingsTarget: SPEND_ALERT_THRESHOLD_SETTINGS.window.id,
      })
    );
    await waitFor(() => texts(view.renderer).includes(i18n.t('spendAlerts.subtitle')));

    expect(scrollTarget(view.renderer)).toBe(SPEND_ALERT_THRESHOLD_SETTINGS.window.id);
    expect(targetIds(view.renderer)).toContain(SPEND_ALERT_THRESHOLD_SETTINGS.window.id);
  });
});
