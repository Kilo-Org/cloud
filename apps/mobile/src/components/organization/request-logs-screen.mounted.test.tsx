/* eslint-disable max-lines -- one mounted suite covers the screen's gate, its four body states, the window stepper and the row fields */
/* eslint-disable require-await -- test callbacks flush renders without an awaited operation */

// Request-logs screen state contract: the billing-role gate, the skeleton while a
// window loads, one failure body whose copy and retry come from the shared
// failure classifier, the empty state, the row's fields, the truncation notice,
// the window stepper that is both the time range and the paging, and a pull that
// refetches the read in place and announces its failure. The query layer is
// mocked so each state is driven directly through the screen JSX, the same way
// the audit-log suite does it.

import {
  REQUEST_LOGS_LIMIT,
  REQUEST_LOGS_START_TIME_MAX_AGE_DAYS,
  REQUEST_LOGS_WINDOW_HOURS,
} from '@kilocode/app-shared/organizations';
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
// The side-effect registration of the i18n module rides on the named import
// above; the screen reaches this adapter through `use-manual-refresh`, and
// importing the mocked module here is how the test reads its spy.
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { isolateLtrBidiText } from '@/lib/bidi';
import {
  canStepOlderTo,
  clampWindowEndMs,
  HOUR_MS,
  mergePickedDate,
  mergePickedTime,
  oldestReachableWindowEndMs,
  WINDOW_MS,
} from './request-log-window';
import { OrganizationRequestLogsScreen } from './request-logs-screen';

const STEPS_TO_HISTORY_BOUND = Math.ceil(
  (REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 - 1) / REQUEST_LOGS_WINDOW_HOURS
);

const logsQuery = vi.hoisted(() => ({
  startTimes: [] as string[],
  enabled: [] as boolean[],
  filters: [] as unknown[],
  data: undefined as unknown,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

const membersQuery = vi.hoisted(() => ({
  data: undefined as
    | {
        members: readonly {
          id?: string;
          name?: string;
          email?: string;
          status?: string;
        }[];
      }
    | undefined,
  isPending: false,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

const platform = vi.hoisted(() => ({ OS: 'android' as 'android' | 'ios' }));

const boundary = {
  organizationId: 'org-1' as string | null,
  role: 'owner' as string | null,
  isResolving: false,
};

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => ({
    organizationId: boundary.organizationId,
    role: boundary.role,
    org:
      boundary.organizationId == null
        ? null
        : {
            id: boundary.organizationId,
            plan: 'teams',
            organizationName: 'Acme',
          },
    isResolving: boundary.isResolving,
  }),
  useOrgWithMembers: () => membersQuery,
}));

vi.mock('@/lib/hooks/use-org-billing-queries', () => ({
  useOrgRequestLogs: (...args: [string | null, string, boolean, unknown?]) => {
    const [, startTime, enabled, filters] = args;
    logsQuery.startTimes.push(startTime);
    logsQuery.enabled.push(enabled);
    logsQuery.filters.push(filters);
    return {
      data: logsQuery.data,
      error: logsQuery.error,
      isFetching: logsQuery.isFetching,
      refetch: logsQuery.refetch,
    };
  },
}));

// `vi.mock` factories are hoisted above this file's imports, so they import
// `createElement` themselves rather than closing over the top-level import.
// The list is a native list in production; here it renders the rows and the
// footer element it was given, and forwards its own props (the pull control
// among them) onto the host node, so the suite reads them from there.
vi.mock('@shopify/flash-list', async () => {
  const { createElement: h, Fragment: fragment } = await import('react');
  return {
    FlashList: (props: {
      data: unknown[];
      renderItem: (info: { item: unknown; index: number }) => unknown;
      ListFooterComponent?: unknown;
    }) =>
      h(
        'FlashList',
        props,
        props.data.map((item, index) =>
          h(fragment, { key: index }, props.renderItem({ item, index }) as never)
        ),
        props.ListFooterComponent as never
      ),
  };
});

// The screen's empty and failure bodies ride in `TabScreenScrollView`, so a
// pull handed to a `placement="top"` state (which renders no scroller and drops
// the prop) would never reach the gesture. The stub forwards every prop onto a
// host node, so the suite reads the control from the scroller the screen
// actually renders.
vi.mock('@/components/tab-screen', async () => {
  const { createElement: h } = await import('react');
  return {
    useTabBarBottomPadding: () => 0,
    TabScreenScrollView: (props: { children?: unknown }) => h('TabScreenScrollView', props),
  };
});

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: 'black', secondaryForeground: 'blue', card: '#ffffff' }),
  useMutedDisabledInk: () => '#999999',
}));

vi.mock('@/components/ui/icons', () => ({
  Clock: 'Clock',
  Logs: 'Logs',
  SlidersHorizontal: 'SlidersHorizontal',
  Users: 'Users',
  X: 'X',
}));

vi.mock('@expo/ui/community/datetime-picker', () => ({ DateTimePicker: 'NativeDateTimePicker' }));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));

vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
  DirectionalArrowRight: 'DirectionalArrowRight',
  DirectionalChevronLeft: 'DirectionalChevronLeft',
  DirectionalChevronRight: 'DirectionalChevronRight',
  DirectionalLogs: 'DirectionalLogs',
}));

vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));

vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));

// The failed pull announces through this adapter, and the real module pulls
// native deps; the spy records the screen's announcement instead.
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));

vi.mock('@/components/organization/organization-boundary', async () => {
  const { createElement: h } = await import('react');
  return {
    OrganizationBoundary: (props: { title?: string }) => h('OrganizationBoundary', props),
  };
});

vi.mock('@/components/organization/permission-denied', async () => {
  const { createElement: h } = await import('react');
  return {
    PermissionDenied: (props: { description?: string }) => h('PermissionDenied', props),
  };
});

vi.mock('@/components/query-error', async () => {
  const { createElement: h } = await import('react');
  return {
    QueryError: (props: { onRetry?: () => void; isRetrying?: boolean; variant?: string }) =>
      h('QueryError', props),
  };
});

vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return {
    StateAction: 'StateAction',
    EmptyState: (props: { title?: string; description?: string }) => h('EmptyState', props),
  };
});

vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return { ScreenHeader: (props: { title?: string }) => h('ScreenHeader', props) };
});

vi.mock('@/components/ui/button', async () => {
  const { createElement: h } = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Button', props, props.children as never),
  };
});

vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Text', props, props.children as never),
  };
});

vi.mock('react-native', () => ({ Platform: platform, ScrollView: 'ScrollView', View: 'View' }));

function entries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `log-${index}`,
    created_at: '2026-01-01T10:00:00.000Z',
    user: { id: 'user-1', name: 'Owner', email: 'owner@example.com' },
    model: 'anthropic/claude-sonnet-4',
    provider: 'Anthropic',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 1_000_000,
    input_tokens: 1234,
    output_tokens: 567,
    cache_hit_tokens: 0,
    is_user_byok: index === 0,
    has_error: false,
    project_id: null,
    feature: null,
    latency_ms: null,
    generation_time_ms: null,
  }));
}

function mount() {
  return renderWithProviders(createElement(OrganizationRequestLogsScreen));
}

type Handler = () => void;

/** Props a pull-to-refresh control carries. */
type PullControl = ReactElement<{ refreshing: boolean; onRefresh: () => void }>;

/**
 * The pull gesture a pull-to-refresh surface carries; a missing one fails the
 * test. The control is a host stub here (`'RefreshControl'`), so it is read
 * from the host's props rather than found by type.
 */
function pullControl(host: ReactTestInstance): PullControl {
  const control = host.props.refreshControl as PullControl | undefined;
  if (!control) {
    throw new Error(`${String(host.type)} rendered no pull control`);
  }
  return control;
}

/** The element's callback, narrowed out of the renderer's untyped props. */
function handlerOf(node: ReactTestInstance, name: 'onPress' | 'onRetry'): Handler | undefined {
  const handler: unknown = node.props[name];
  return typeof handler === 'function' ? (handler as Handler) : undefined;
}

function texts(renderer: { root: ReactTestInstance }): string[] {
  return renderer.root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

function findByTestID(renderer: { root: ReactTestInstance }, testID: string): ReactTestInstance {
  const [node] = renderer.root.findAllByProps({ testID });
  if (!node) {
    throw new Error(`missing testID ${testID}`);
  }
  return node;
}

function firstByType(renderer: { root: ReactTestInstance }, type: string): ReactTestInstance {
  const [node] = renderer.root.findAllByType(type);
  if (!node) {
    throw new Error(`missing ${type}`);
  }
  return node;
}

function callProp(node: ReactTestInstance, name: string, ...args: unknown[]): void {
  const handler: unknown = node.props[name];
  if (typeof handler !== 'function') {
    throw new TypeError(`${String(node.type)} has no ${name} handler`);
  }
  (handler as (...values: unknown[]) => void)(...args);
}

function findFormField(renderer: { root: ReactTestInstance }, label: string): ReactTestInstance {
  const node = renderer.root
    .findAllByType('FormField')
    .find(candidate => candidate.props.label === label);
  if (!node) {
    throw new Error(`missing FormField ${label}`);
  }
  return node;
}

function findFilterChip(renderer: { root: ReactTestInstance }, label: string): ReactTestInstance {
  const node = renderer.root
    .findAllByType('FilterChip')
    .find(candidate => candidate.props.label === label);
  if (!node) {
    throw new Error(`missing FilterChip ${label}`);
  }
  return node;
}

function findChoiceRow(renderer: { root: ReactTestInstance }, label: string): ReactTestInstance {
  const node = renderer.root
    .findAllByType('ChoiceRow')
    .find(candidate => candidate.props.label === label);
  if (!node) {
    throw new Error(`missing ChoiceRow ${label}`);
  }
  return node;
}

async function openFilterSheet(renderer: { root: ReactTestInstance }): Promise<ReactTestInstance> {
  await act(async () => {
    callProp(findByTestID(renderer, 'request-logs-open-filters'), 'onPress');
  });
  return firstByType(renderer, 'Sheet');
}

beforeEach(() => {
  logsQuery.startTimes = [];
  logsQuery.enabled = [];
  logsQuery.filters = [];
  logsQuery.data = undefined;
  logsQuery.error = null;
  logsQuery.isFetching = false;
  logsQuery.refetch.mockClear();
  // The pull reads the settled result, so the spy resolves one by default.
  logsQuery.refetch.mockResolvedValue({ isError: false });
  membersQuery.data = {
    members: [
      { id: 'user-1', name: 'Owner', email: 'owner@example.com', status: 'active' },
      { id: 'user-2', name: 'Ada', email: 'ada@example.com', status: 'active' },
    ],
  };
  membersQuery.isPending = false;
  membersQuery.error = null;
  membersQuery.isFetching = false;
  membersQuery.refetch.mockReset();
  platform.OS = 'android';
  vi.mocked(announcingToast.error).mockClear();
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.isResolving = false;
});

describe('OrganizationRequestLogsScreen', () => {
  it('refuses a member without the billing role', async () => {
    boundary.role = 'member';
    const { renderer, unmount } = await mount();

    const [denied] = renderer.root.findAllByType('PermissionDenied');
    // The refusal's copy lives in the catalog; this pins that the state reads
    // this screen's own key, so a member sees the roles and the next step.
    expect(denied?.props.description).toBe(i18n.t('organization.requestLogs.permissionDenied'));
    // The gate is also what the query reads: a member never asks the server.
    expect(logsQuery.enabled.at(-1)).toBe(false);
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
    unmount();
  });

  it('holds row skeletons while the window loads', async () => {
    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
    unmount();
  });

  it('names the connection for a failure that never reached the server', async () => {
    // The read settles instead of pausing, so an offline cold start fails with
    // the transport rejection rather than a paused read.
    logsQuery.error = new TypeError('Network request failed');
    const { renderer, unmount } = await mount();

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('offline');
    // The failure replaced the skeleton, which is the point of settling.
    expect(renderer.root.findAllByType('Skeleton')).toHaveLength(0);
    await act(() => {
      if (error) {
        handlerOf(error, 'onRetry')?.();
      }
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('offers the retry a server failure can use', async () => {
    logsQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'boom' } };
    const { renderer, unmount } = await mount();

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('server');
    await act(() => {
      if (error) {
        handlerOf(error, 'onRetry')?.();
      }
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('names a refusal and offers no retry', async () => {
    logsQuery.error = { data: { code: 'FORBIDDEN', message: 'not allowed' } };
    const { renderer, unmount } = await mount();

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('permission');
    // Asking again returns the same verdict, so the state has no action.
    expect(error?.props.onRetry).toBeUndefined();
    unmount();
  });

  it('names a removed window as not-found and offers no retry', async () => {
    logsQuery.error = { data: { code: 'NOT_FOUND', message: 'no such organization' } };
    const { renderer, unmount } = await mount();

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('not-found');
    expect(error?.props.onRetry).toBeUndefined();
    unmount();
  });

  it('keeps its own copy for a terminal failure that no retry can fix', async () => {
    // The procedure rejects a start time outside its own bound with a bad
    // request, and the device clock supplies that time, so this branch is
    // reachable from the screen. Its state withholds the retry, so the copy
    // must not promise one.
    logsQuery.error = { data: { code: 'BAD_REQUEST', message: 'Start time must be recent' } };
    const { renderer, unmount } = await mount();

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('server');
    expect(error?.props.message).toBe("Couldn't load request logs.");
    expect(error?.props.onRetry).toBeUndefined();
    unmount();
  });

  it('shows the empty state when the hour has no requests', async () => {
    logsQuery.data = [];
    const { renderer, unmount } = await mount();

    const [empty] = renderer.root.findAllByType('EmptyState');
    expect(empty?.props.title).toBe('No requests in this hour');
    // The window header names the hour; the description points at the paging
    // control, so it is here while an older hour still exists.
    expect(empty?.props.description).toBe('Use Older hour to see earlier requests.');
    unmount();
  });

  it('drops the Older-hour pointer once the history bound stops the step', async () => {
    logsQuery.data = [];
    const { renderer, unmount } = await mount();

    const buttons = renderer.root.findAllByType('Button');
    const older = buttons.find(node => node.props.accessibilityLabel === 'Older hour');
    expect(older).toBeDefined();
    // The oldest reachable window end is one hour inside the age bound, so the
    // older control stays enabled until the shared window reaches it.
    // Driving those presses inside one act keeps the test focused on the state
    // transition instead of paying one render per step.
    expect(older?.props.disabled).toBe(false);
    const pressOlder = older ? handlerOf(older, 'onPress') : undefined;
    expect(pressOlder).toBeDefined();
    act(() => {
      for (let step = 0; step < STEPS_TO_HISTORY_BOUND; step += 1) {
        pressOlder?.();
      }
    });
    expect(older?.props.disabled).toBe(true);

    const [empty] = renderer.root.findAllByType('EmptyState');
    expect(empty?.props.title).toBe('No requests in this hour');
    // A pointer at a disabled control would be a dead end; at the bound the
    // state names the bound instead, so the reader knows why Older hour is off.
    expect(empty?.props.description).toBe('This is as far back as request logs go.');
    unmount();
  });

  it('prints every field the web table shows, and the BYOK marker', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();

    const painted = texts(renderer);
    expect(painted).toContain('anthropic/claude-sonnet-4');
    expect(painted).toContain('Owner');
    expect(painted).toContain('Anthropic');
    expect(painted).toContain('$1.00');
    expect(painted.some(text => text.includes('1,234 in'))).toBe(true);
    expect(painted.some(text => text.includes('567 out'))).toBe(true);
    // One row line carries the time and the token pair, so the catalog's own
    // ` · ` spaces both dots. The time is a first-strong isolate, so its AM/PM
    // marker stays beside the clock in either direction.
    const meta = painted.find(text => text.includes('1,234 in') && text.includes('·'));
    expect(meta).toBeDefined();
    expect(meta?.startsWith('\u2068')).toBe(true);
    expect(meta).toContain('\u2069 · ');
    expect(meta?.split('·')).toHaveLength(3);
    expect(painted).toContain('BYOK');
    unmount();
  });

  it('marks a window whose rows hit the server cap as truncated', async () => {
    logsQuery.data = entries(REQUEST_LOGS_LIMIT);
    const { renderer, unmount } = await mount();

    expect(texts(renderer)).toContain('This hour has more requests than the list shows.');
    unmount();
  });

  it('stops the stepper inside the oldest start time the server accepts', () => {
    const anchor = Date.parse('2026-11-17T12:00:00.000Z');
    const maxAgeMs = REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 * HOUR_MS;
    // The procedure measures the window end against its own clock, which runs
    // later than the mount-time anchor, so the exact maximum-age edge is
    // refused and the step one hour inside it is the oldest one offered.
    expect(canStepOlderTo(anchor - maxAgeMs, anchor)).toBe(false);
    expect(canStepOlderTo(anchor - maxAgeMs + HOUR_MS, anchor)).toBe(true);
    expect(canStepOlderTo(anchor, anchor)).toBe(true);
  });

  it('steps a window at a time, and never forward past the current hour', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();

    const buttons = renderer.root.findAllByType('Button');
    const older = buttons.find(node => node.props.accessibilityLabel === 'Older hour');
    const newer = buttons.find(node => node.props.accessibilityLabel === 'Newer hour');
    expect(older).toBeDefined();
    // Nothing newer than now exists, so the trailing step starts disabled.
    expect(newer?.props.disabled).toBe(true);

    const anchor = Date.parse(logsQuery.startTimes.at(-1) ?? '');
    await act(() => {
      if (older) {
        handlerOf(older, 'onPress')?.();
      }
    });
    const previous = Date.parse(logsQuery.startTimes.at(-1) ?? '');
    expect(anchor - previous).toBe(WINDOW_MS);
    // The header names the window the rows belong to. Each clock is a
    // first-strong isolate, so the AM/PM marker stays beside its own clock and
    // the catalog's join keeps the pair in the language's order.
    const range = texts(renderer).find(text => text.includes('–'));
    expect(range).toBeDefined();
    expect(range?.split('\u2068')).toHaveLength(3);
    expect(range).not.toContain('\u2066');

    const stepBack = renderer.root
      .findAllByType('Button')
      .find(node => node.props.accessibilityLabel === 'Newer hour');
    await act(() => {
      if (stepBack) {
        handlerOf(stepBack, 'onPress')?.();
      }
    });
    expect(Date.parse(logsQuery.startTimes.at(-1) ?? '')).toBe(anchor);
    unmount();
  });

  it('holds the boundary until the organization resolves', async () => {
    boundary.isResolving = true;
    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('OrganizationBoundary')).toHaveLength(1);
    unmount();
  });

  it('titles the screen with the row that opened it', async () => {
    const { renderer, unmount } = await mount();

    const [header] = renderer.root.findAllByType('ScreenHeader');
    expect(header?.props.title).toBe(i18n.t('organization.settingsOnWeb.requestLogs'));
    unmount();
  });

  it('clamps jumped window ends and preserves the local component Android picks separately', () => {
    const anchor = Date.parse('2026-11-17T12:00:00.000Z');
    const oldest = oldestReachableWindowEndMs(anchor);
    expect(oldest).toBe(anchor - (REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 - 1) * HOUR_MS);
    expect(clampWindowEndMs(oldest - WINDOW_MS, anchor)).toBe(oldest);
    expect(clampWindowEndMs(anchor + WINDOW_MS, anchor)).toBe(anchor);
    expect(clampWindowEndMs(anchor - WINDOW_MS, anchor)).toBe(anchor - WINDOW_MS);

    const current = new Date(2026, 0, 10, 14, 25, 30, 0).getTime();
    const mergedDate = new Date(mergePickedDate(current, new Date(2025, 5, 7, 1, 2, 3, 4)));
    expect([mergedDate.getFullYear(), mergedDate.getMonth(), mergedDate.getDate()]).toEqual([
      2025, 5, 7,
    ]);
    expect([mergedDate.getHours(), mergedDate.getMinutes(), mergedDate.getSeconds()]).toEqual([
      14, 25, 30,
    ]);

    const mergedTime = new Date(mergePickedTime(current, new Date(2025, 5, 7, 9, 8, 7, 6)));
    expect([mergedTime.getFullYear(), mergedTime.getMonth(), mergedTime.getDate()]).toEqual([
      2026, 0, 10,
    ]);
    expect([mergedTime.getHours(), mergedTime.getMinutes(), mergedTime.getSeconds()]).toEqual([
      9, 8, 7,
    ]);
  });

  it('jumps through Android date then time pickers and preserves each local component', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();
    const anchorMs = Date.parse(logsQuery.startTimes[0] ?? '');
    const anchor = new Date(anchorMs);

    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-jump-to-time'), 'onPress');
    });
    const datePicker = firstByType(renderer, 'NativeDateTimePicker');
    expect(datePicker.props.mode).toBe('date');
    const pickedDay = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - 1);
    await act(async () => {
      callProp(datePicker, 'onValueChange', {}, pickedDay);
    });

    const timePicker = firstByType(renderer, 'NativeDateTimePicker');
    expect(timePicker.props.mode).toBe('time');
    const merged = timePicker.props.value as Date;
    expect([merged.getFullYear(), merged.getMonth(), merged.getDate()]).toEqual([
      pickedDay.getFullYear(),
      pickedDay.getMonth(),
      pickedDay.getDate(),
    ]);
    expect([merged.getHours(), merged.getMinutes(), merged.getSeconds()]).toEqual([
      anchor.getHours(),
      anchor.getMinutes(),
      anchor.getSeconds(),
    ]);

    await act(async () => {
      callProp(timePicker, 'onValueChange', {}, new Date(2000, 0, 1, 9, 30, 0, 0));
    });
    const expected = new Date(
      pickedDay.getFullYear(),
      pickedDay.getMonth(),
      pickedDay.getDate(),
      9,
      30,
      0,
      0
    ).getTime();
    expect(logsQuery.startTimes.at(-1)).toBe(new Date(expected).toISOString());
    unmount();
  });

  it('clamps a jumped window to the history bound and offers a jump back to now', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();
    const anchorMs = Date.parse(logsQuery.startTimes[0] ?? '');

    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-jump-to-time'), 'onPress');
    });
    await act(async () => {
      callProp(
        firstByType(renderer, 'NativeDateTimePicker'),
        'onValueChange',
        {},
        new Date(2000, 0, 1)
      );
    });
    await act(async () => {
      callProp(
        firstByType(renderer, 'NativeDateTimePicker'),
        'onValueChange',
        {},
        new Date(2000, 0, 1, 8, 0, 0, 0)
      );
    });
    expect(logsQuery.startTimes.at(-1)).toBe(
      new Date(oldestReachableWindowEndMs(anchorMs)).toISOString()
    );

    const jumpToNow = findByTestID(renderer, 'request-logs-jump-to-now');
    await act(async () => {
      callProp(jumpToNow, 'onPress');
    });
    expect(logsQuery.startTimes.at(-1)).toBe(new Date(anchorMs).toISOString());
    expect(renderer.root.findAllByProps({ testID: 'request-logs-jump-to-now' })).toHaveLength(0);
    unmount();
  });

  it('clamps a future date and time jump to the anchor', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();
    const anchorMs = Date.parse(logsQuery.startTimes[0] ?? '');
    const anchor = new Date(anchorMs);

    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-jump-to-time'), 'onPress');
    });
    await act(async () => {
      callProp(
        firstByType(renderer, 'NativeDateTimePicker'),
        'onValueChange',
        {},
        new Date(anchor.getFullYear() + 2, 0, 1, 0, 0)
      );
    });
    await act(async () => {
      callProp(
        firstByType(renderer, 'NativeDateTimePicker'),
        'onValueChange',
        {},
        new Date(3000, 0, 1, 0, 0, 0, 0)
      );
    });
    expect(logsQuery.startTimes.at(-1)).toBe(new Date(anchorMs).toISOString());
    unmount();
  });

  it('uses one iOS datetime picker and applies or cancels its draft explicitly', async () => {
    platform.OS = 'ios';
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();
    const anchorMs = Date.parse(logsQuery.startTimes[0] ?? '');

    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-jump-to-time'), 'onPress');
    });
    const picker = firstByType(renderer, 'NativeDateTimePicker');
    expect(picker.props.mode).toBe('datetime');
    expect(picker.props.display).toBe('spinner');
    const beforeJump = logsQuery.startTimes.at(-1);
    await act(async () => {
      callProp(picker, 'onValueChange', {}, new Date(2000, 0, 1, 9, 30));
    });
    expect(logsQuery.startTimes.at(-1)).toBe(beforeJump);

    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-date-jump-apply'), 'onPress');
    });
    expect(logsQuery.startTimes.at(-1)).toBe(
      new Date(oldestReachableWindowEndMs(anchorMs)).toISOString()
    );
    expect(renderer.root.findAllByType('NativeDateTimePicker')).toHaveLength(0);

    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-jump-to-time'), 'onPress');
    });
    await act(async () => {
      callProp(
        firstByType(renderer, 'NativeDateTimePicker'),
        'onValueChange',
        {},
        new Date(2005, 0, 1, 9, 30)
      );
    });
    const committed = logsQuery.startTimes.at(-1);
    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-date-jump-cancel'), 'onPress');
    });
    expect(logsQuery.startTimes.at(-1)).toBe(committed);
    expect(renderer.root.findAllByType('NativeDateTimePicker')).toHaveLength(0);
    unmount();
  });

  it('applies filters from the sheet, shows active chips, removes one and clears them', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();
    const sheet = await openFilterSheet(renderer);
    expect(sheet.props.visible).toBe(true);

    await act(async () => {
      callProp(findChoiceRow(renderer, 'Ada'), 'onPress');
      callProp(
        findFormField(renderer, i18n.t('organization.requestLogs.filters.modelPrefix')),
        'onChangeText',
        'anthropic/'
      );
      callProp(findFilterChip(renderer, i18n.t('models.auto.efficient')), 'onPress');
      callProp(
        findFilterChip(renderer, i18n.t('organization.requestLogs.filters.taskTypes.debugging')),
        'onPress'
      );
    });
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onDone');
    });
    const applied = {
      userId: 'user-2',
      modelPrefix: 'anthropic/',
      autoModel: KILO_AUTO_MODEL_TIERS.efficient.id,
      taskType: 'debugging',
    };
    expect(logsQuery.filters.at(-1)).toEqual(applied);
    expect(firstByType(renderer, 'Sheet').props.visible).toBe(false);

    const painted = texts(renderer);
    expect(painted).toContain('User: Ada');
    expect(painted).toContain(`Model prefix: ${isolateLtrBidiText('anthropic/')}`);
    expect(painted).toContain(`Auto model: ${i18n.t('models.auto.efficient')}`);
    expect(painted).toContain(
      `Task type: ${i18n.t('organization.requestLogs.filters.taskTypes.debugging')}`
    );

    await act(async () => {
      callProp(findByTestID(renderer, 'request-log-filter-chip-userId'), 'onPress');
    });
    expect(logsQuery.filters.at(-1)).toEqual({
      modelPrefix: 'anthropic/',
      autoModel: KILO_AUTO_MODEL_TIERS.efficient.id,
      taskType: 'debugging',
    });
    expect(renderer.root.findAllByProps({ testID: 'request-log-filter-chip-userId' })).toHaveLength(
      0
    );

    await act(async () => {
      callProp(findByTestID(renderer, 'request-logs-clear-filters'), 'onPress');
    });
    expect(logsQuery.filters.at(-1)).toEqual({});
    expect(
      renderer.root.findAllByProps({ testID: 'request-log-filter-chip-modelPrefix' })
    ).toHaveLength(0);
    unmount();
  });

  it('discards a canceled draft and reopens with the committed filters', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();
    const modelPrefixLabel = i18n.t('organization.requestLogs.filters.modelPrefix');
    await openFilterSheet(renderer);
    await act(async () => {
      callProp(findFormField(renderer, modelPrefixLabel), 'onChangeText', 'anthropic/');
    });
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onDone');
    });
    expect(logsQuery.filters.at(-1)).toEqual({ modelPrefix: 'anthropic/' });

    await openFilterSheet(renderer);
    expect(findFormField(renderer, modelPrefixLabel).props.defaultValue).toBe('anthropic/');
    await act(async () => {
      callProp(findFormField(renderer, modelPrefixLabel), 'onChangeText', 'openai/');
    });
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onCancel');
    });
    expect(firstByType(renderer, 'Sheet').props.visible).toBe(false);
    expect(logsQuery.filters.at(-1)).toEqual({ modelPrefix: 'anthropic/' });

    await openFilterSheet(renderer);
    expect(findFormField(renderer, modelPrefixLabel).props.defaultValue).toBe('anthropic/');
    unmount();
  });

  it('keeps an invalid project id in the sheet and shows its validation error', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();
    const projectIdLabel = i18n.t('organization.requestLogs.filters.projectId');
    const modelPrefixLabel = i18n.t('organization.requestLogs.filters.modelPrefix');
    await openFilterSheet(renderer);
    await act(async () => {
      callProp(findFormField(renderer, projectIdLabel), 'onChangeText', 'project\0id');
    });
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onDone');
    });
    expect(firstByType(renderer, 'Sheet').props.visible).toBe(true);
    expect(logsQuery.filters.at(-1)).toEqual({});
    expect(findFormField(renderer, projectIdLabel).props.error).toBe(
      i18n.t('organization.requestLogs.filters.projectIdInvalid')
    );

    await act(async () => {
      callProp(findFormField(renderer, projectIdLabel), 'onChangeText', 'project-1');
    });
    expect(findFormField(renderer, projectIdLabel).props.error).toBeUndefined();
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onDone');
    });
    expect(logsQuery.filters.at(-1)).toEqual({ projectId: 'project-1' });

    await openFilterSheet(renderer);
    await act(async () => {
      callProp(findFormField(renderer, modelPrefixLabel), 'onChangeText', 'a'.repeat(201));
    });
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onDone');
    });
    expect(firstByType(renderer, 'Sheet').props.visible).toBe(true);
    expect(findFormField(renderer, modelPrefixLabel).props.error).toBe(
      i18n.t('organization.requestLogs.filters.modelPrefixTooLong', { max: 200 })
    );
    unmount();
  });

  it('shows filtered empty copy with a clear action', async () => {
    logsQuery.data = [];
    const { renderer, unmount } = await mount();
    await openFilterSheet(renderer);
    await act(async () => {
      callProp(
        findFormField(renderer, i18n.t('organization.requestLogs.filters.modelPrefix')),
        'onChangeText',
        'anthropic/'
      );
    });
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onDone');
    });

    const filtered = renderer.root
      .findAllByType('EmptyState')
      .find(node => node.props.title === i18n.t('organization.requestLogs.emptyFilteredTitle'));
    expect(filtered).toBeDefined();
    expect(filtered?.props.description).toBe(
      i18n.t('organization.requestLogs.emptyFilteredDescription')
    );
    const action = filtered?.props.action as ReactElement<{
      label: string;
      onPress: () => void;
    }>;
    expect(action.type).toBe('StateAction');
    expect(action.props.label).toBe(i18n.t('common.clearFilters'));
    await act(async () => {
      action.props.onPress();
    });
    expect(logsQuery.filters.at(-1)).toEqual({});
    const unfiltered = renderer.root
      .findAllByType('EmptyState')
      .find(node => node.props.title === i18n.t('organization.requestLogs.emptyTitle'));
    expect(unfiltered).toBeDefined();
    unmount();
  });

  it('resets active filters and the sheet draft when the organization changes', async () => {
    logsQuery.data = entries(1);
    const { renderer, queryClient, unmount } = await mount();
    await openFilterSheet(renderer);
    await act(async () => {
      callProp(findChoiceRow(renderer, 'Ada'), 'onPress');
    });
    await act(async () => {
      callProp(firstByType(renderer, 'SheetHeader'), 'onDone');
    });
    expect(logsQuery.filters.at(-1)).toEqual({ userId: 'user-2' });

    await openFilterSheet(renderer);
    await act(async () => {
      callProp(
        findFormField(renderer, i18n.t('organization.requestLogs.filters.projectId')),
        'onChangeText',
        'draft-project'
      );
    });
    boundary.organizationId = 'org-2';
    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OrganizationRequestLogsScreen)
        )
      );
      await Promise.resolve();
    });
    expect(logsQuery.filters.at(-1)).toEqual({});
    expect(firstByType(renderer, 'Sheet').props.visible).toBe(false);
    expect(renderer.root.findAllByProps({ testID: 'request-log-filter-chip-userId' })).toHaveLength(
      0
    );

    await openFilterSheet(renderer);
    expect(
      findFormField(renderer, i18n.t('organization.requestLogs.filters.projectId')).props
        .defaultValue
    ).toBe('');
    expect(
      findChoiceRow(renderer, i18n.t('organization.requestLogs.filters.allUsers')).props.selected
    ).toBe(true);
    unmount();
  });

  it('shows member loading rows in the filter sheet', async () => {
    membersQuery.data = undefined;
    membersQuery.isPending = true;
    const { renderer, unmount } = await mount();
    await openFilterSheet(renderer);
    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(renderer.root.findAllByType('ChoiceRow')).toHaveLength(0);
    unmount();
  });

  it('shows the member lookup error and retries it', async () => {
    membersQuery.data = undefined;
    membersQuery.isPending = false;
    membersQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'failed' } };
    const { renderer, unmount } = await mount();
    await openFilterSheet(renderer);
    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('server');
    if (!error) {
      throw new Error('missing member QueryError');
    }
    await act(async () => {
      callProp(error, 'onRetry');
    });
    expect(membersQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('shows the empty member state in the filter sheet', async () => {
    membersQuery.data = { members: [] };
    const { renderer, unmount } = await mount();
    await openFilterSheet(renderer);
    const empty = renderer.root
      .findAllByType('EmptyState')
      .find(node => node.props.title === i18n.t('organization.requestLogs.filters.emptyMembers'));
    expect(empty).toBeDefined();
    unmount();
  });
});

describe('OrganizationRequestLogsScreen pull to refresh', () => {
  // The pull is read from the scroller the screen actually renders, never from
  // the state inside it: a `placement="top"` state renders no scroller and
  // drops a `refreshControl`, so a pull handed to one would leave the gesture
  // with nowhere to land while the suite still passed.
  it('puts the pull on the scroller over the empty hour and refetches from it', async () => {
    // The hour settled with no rows, so this scroller carries the only pull.
    logsQuery.data = [];
    const { renderer, unmount } = await mount();

    const [scroller] = renderer.root.findAllByType('TabScreenScrollView');
    if (!scroller) {
      throw new Error('the empty hour rendered no scroller');
    }
    const control = pullControl(scroller);
    expect(control.type).toBe('RefreshControl');
    expect(control.props.refreshing).toBe(false);
    expect(logsQuery.refetch).not.toHaveBeenCalled();

    await act(async () => {
      control.props.onRefresh();
      await Promise.resolve();
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    // The pull succeeded, so nothing is announced.
    expect(announcingToast.error).not.toHaveBeenCalled();
    unmount();
  });

  it('puts the pull on the scroller over the failure body and refetches from it', async () => {
    // A failure that never left the device: the body is the only surface, so a
    // reader with no connection must still be able to pull the read again.
    logsQuery.error = new TypeError('Network request failed');
    const { renderer, unmount } = await mount();

    const [scroller] = renderer.root.findAllByType('TabScreenScrollView');
    if (!scroller) {
      throw new Error('the failure body rendered no scroller');
    }
    const control = pullControl(scroller);
    expect(control.type).toBe('RefreshControl');
    expect(logsQuery.refetch).not.toHaveBeenCalled();

    await act(async () => {
      control.props.onRefresh();
      await Promise.resolve();
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('announces a failed pull once and keeps the empty copy on screen', async () => {
    // The read already settled empty; only the pull's own verdict fails, so the
    // screen announces it instead of replacing what is on screen.
    logsQuery.data = [];
    logsQuery.refetch.mockResolvedValue({ isError: true });
    const { renderer, unmount } = await mount();

    const [scroller] = renderer.root.findAllByType('TabScreenScrollView');
    if (!scroller) {
      throw new Error('the empty hour rendered no scroller');
    }

    await act(async () => {
      pullControl(scroller).props.onRefresh();
      await Promise.resolve();
    });

    expect(announcingToast.error).toHaveBeenCalledTimes(1);
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.couldNotRefresh'));
    const [stillEmpty] = renderer.root.findAllByType('EmptyState');
    expect(stillEmpty?.props.title).toBe('No requests in this hour');
    unmount();
  });

  it('keeps the list branch on its own pull, not in the state scroller', async () => {
    logsQuery.data = entries(2);
    const { renderer, unmount } = await mount();

    // The rows are a virtualized list, so its own pull is the only one; nesting
    // it in the state scroller would break the list's recycling.
    expect(renderer.root.findAllByType('TabScreenScrollView')).toHaveLength(0);
    const [list] = renderer.root.findAllByType('FlashList');
    if (!list) {
      throw new Error('the rows were not handed to the list');
    }
    const control = pullControl(list);
    expect(control.type).toBe('RefreshControl');

    await act(async () => {
      control.props.onRefresh();
      await Promise.resolve();
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });
});
