/* eslint-disable max-lines -- one mounted suite covers the screen's gate, its four body states, the window stepper and the row fields */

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
import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
// The side-effect registration of the i18n module rides on the named import
// above; the screen reaches this adapter through `use-manual-refresh`, and
// importing the mocked module here is how the test reads its spy.
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  canStepOlderTo,
  ENKRYPT_USAGE_WINDOW_HOURS,
  ENKRYPT_WINDOW_MS,
  HOUR_MS,
  WINDOW_MS,
} from './request-log-window';
import { OrganizationRequestLogsScreen } from './request-logs-screen';

const STEPS_TO_HISTORY_BOUND = Math.ceil(
  (REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 - 1) / REQUEST_LOGS_WINDOW_HOURS
);
const STEPS_TO_GUARDRAILS_HISTORY_BOUND = Math.ceil(
  (REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 - 1) / ENKRYPT_USAGE_WINDOW_HOURS
);

const logsQuery = vi.hoisted(() => ({
  startTimes: [] as string[],
  enabled: [] as boolean[],
  data: undefined as unknown,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

const enkryptQuery = vi.hoisted(() => ({
  filters: [] as {
    startTime: string;
    userId?: string;
    outcome?: string;
    guardrail?: string;
  }[],
  enabled: [] as boolean[],
  data: undefined as unknown,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

const membership = vi.hoisted(() => ({
  data: null as {
    settings?: { kilo_encrypt?: boolean | null };
    members?: {
      id: string;
      name?: string | null;
      email?: string | null;
      status: string;
    }[];
  } | null,
  isFetching: false,
  isError: false,
  refetch: vi.fn(),
}));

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
  useOrgWithMembers: () => membership,
}));

vi.mock('@/lib/hooks/use-org-billing-queries', () => ({
  useOrgRequestLogs: (_organizationId: string | null, startTime: string, enabled: boolean) => {
    logsQuery.startTimes.push(startTime);
    logsQuery.enabled.push(enabled);
    return {
      data: logsQuery.data,
      error: logsQuery.error,
      isFetching: logsQuery.isFetching,
      refetch: logsQuery.refetch,
    };
  },
  useOrgEnkryptUsage: (
    _organizationId: string | null,
    filters: {
      startTime: string;
      userId?: string;
      outcome?: string;
      guardrail?: string;
    },
    enabled: boolean
  ) => {
    enkryptQuery.filters.push(filters);
    enkryptQuery.enabled.push(enabled);
    return {
      data: enkryptQuery.data,
      error: enkryptQuery.error,
      isFetching: enkryptQuery.isFetching,
      refetch: enkryptQuery.refetch,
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
  useThemeColors: () => ({ foreground: 'black' }),
  useMutedDisabledInk: () => '#999999',
}));

vi.mock('@/components/ui/icons', () => ({ Logs: 'Logs', X: 'X' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/menu-sheet', () => ({ MenuSheet: 'MenuSheet' }));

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

vi.mock('react-native', () => ({ View: 'View' }));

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

beforeEach(() => {
  logsQuery.startTimes = [];
  logsQuery.enabled = [];
  logsQuery.data = undefined;
  logsQuery.error = null;
  logsQuery.isFetching = false;
  logsQuery.refetch.mockClear();
  // The pull reads the settled result, so the spy resolves one by default.
  logsQuery.refetch.mockResolvedValue({ isError: false });
  enkryptQuery.filters = [];
  enkryptQuery.enabled = [];
  enkryptQuery.data = undefined;
  enkryptQuery.error = null;
  enkryptQuery.isFetching = false;
  enkryptQuery.refetch.mockClear();
  enkryptQuery.refetch.mockResolvedValue({ isError: false });
  membership.data = null;
  membership.isFetching = false;
  membership.isError = false;
  membership.refetch.mockClear();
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

function enableGuardrails(members: NonNullable<typeof membership.data>['members'] = []): void {
  membership.data = { settings: { kilo_encrypt: true }, members };
}

function enkryptEntries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    created_at: '2026-12-29T11:00:00.000Z',
    user: { id: 'user-1', name: 'Owner', email: 'owner@example.com' },
    session_id: null,
    request_id: null,
    requested_model: 'anthropic/claude-sonnet-4',
    outcome: 'allowed',
    fired_detectors: [],
    guardrail: 'input',
    charged_microdollars: 1_000_000,
    latency_ms: 86,
  }));
}

async function openGuardrailsTab(renderer: { root: ReactTestInstance }): Promise<void> {
  const [control] = renderer.root.findAllByType('SegmentedControl');
  if (!control) {
    throw new Error('the screen rendered no tab control');
  }
  await act(async () => {
    (control.props.onChange as (value: string) => void)('guardrails');
    await Promise.resolve();
  });
}

function visibleMenu(renderer: { root: ReactTestInstance }) {
  return renderer.root.findAllByType('MenuSheet').find(menu => menu.props.visible === true);
}

function defined<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`expected ${label}`);
  }
  return value;
}

function chip(renderer: { root: ReactTestInstance }, label: string): ReactTestInstance {
  const found = renderer.root
    .findAllByType('FilterChip')
    .find(candidate => candidate.props.label === label);
  if (!found) {
    throw new Error(`no filter chip labelled ${label}`);
  }
  return found;
}

describe('OrganizationRequestLogsScreen AI guardrails tab', () => {
  it('hides the Guardrails tab without blocking request logs while membership is unavailable', async () => {
    membership.data = null;
    membership.isError = true;
    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('SegmentedControl')).toHaveLength(0);
    // The Requests tab still fires its own read and does not wait on membership.
    expect(logsQuery.enabled.at(-1)).toBe(true);
    expect(enkryptQuery.enabled.every(enabled => !enabled)).toBe(true);
    unmount();
  });

  it('hides the Guardrails tab when guardrail scanning is disabled', async () => {
    membership.data = { settings: { kilo_encrypt: false }, members: [] };
    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('SegmentedControl')).toHaveLength(0);
    expect(logsQuery.enabled.at(-1)).toBe(true);
    expect(enkryptQuery.enabled.at(-1)).toBe(false);
    unmount();
  });

  it('shows the Guardrails tab only when enabled and keeps only the active tab query enabled', async () => {
    enableGuardrails();
    const { renderer, unmount } = await mount();

    const [control] = renderer.root.findAllByType('SegmentedControl');
    const tabControl = defined(control, 'tab control');
    expect(tabControl.props.value).toBe('requests');
    expect(tabControl.props.semantics).toBe('tabs');
    expect((tabControl.props.options as { value: string }[]).map(option => option.value)).toEqual([
      'requests',
      'guardrails',
    ]);
    expect(logsQuery.enabled.at(-1)).toBe(true);
    expect(enkryptQuery.enabled.at(-1)).toBe(false);

    await openGuardrailsTab(renderer);
    expect(logsQuery.enabled.at(-1)).toBe(false);
    expect(enkryptQuery.enabled.at(-1)).toBe(true);

    const [switched] = renderer.root.findAllByType('SegmentedControl');
    const switchedControl = defined(switched, 'switched tab control');
    await act(async () => {
      (switchedControl.props.onChange as (value: string) => void)('requests');
      await Promise.resolve();
    });
    expect(logsQuery.enabled.at(-1)).toBe(true);
    expect(enkryptQuery.enabled.at(-1)).toBe(false);
    unmount();
  });

  it('never fires either org request-log query for a non-billing role', async () => {
    enableGuardrails();
    boundary.role = 'member';
    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('PermissionDenied')).toHaveLength(1);
    expect(logsQuery.enabled.every(enabled => !enabled)).toBe(true);
    expect(enkryptQuery.enabled.every(enabled => !enabled)).toBe(true);
    unmount();
  });

  it('holds row skeletons while the Guardrails window loads', async () => {
    enableGuardrails();
    const { renderer, unmount } = await mount();
    await openGuardrailsTab(renderer);

    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
    unmount();
  });

  it('names the connection for a Guardrails failure and retries only retryable kinds', async () => {
    enableGuardrails();
    enkryptQuery.error = new TypeError('Network request failed');
    const { renderer, unmount } = await mount();
    await openGuardrailsTab(renderer);

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('offline');
    await act(() => {
      if (error) {
        handlerOf(error, 'onRetry')?.();
      }
    });
    expect(enkryptQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();

    enkryptQuery.error = { data: { code: 'BAD_REQUEST', message: 'Start time must be recent' } };
    const terminal = await mount();
    await openGuardrailsTab(terminal.renderer);
    const [terminalError] = terminal.renderer.root.findAllByType('QueryError');
    expect(terminalError?.props.variant).toBe('server');
    expect(terminalError?.props.message).toBe(
      i18n.t('organization.requestLogs.guardrails.loadError')
    );
    expect(terminalError?.props.onRetry).toBeUndefined();
    terminal.unmount();

    enkryptQuery.error = { data: { code: 'FORBIDDEN', message: 'not allowed' } };
    const denied = await mount();
    await openGuardrailsTab(denied.renderer);
    const [refusal] = denied.renderer.root.findAllByType('QueryError');
    expect(refusal?.props.variant).toBe('permission');
    expect(refusal?.props.onRetry).toBeUndefined();
    denied.unmount();
  });

  it('distinguishes filtered empty with a clear-filters action and unfiltered/history-bound copy', async () => {
    enableGuardrails();
    enkryptQuery.data = [];
    const { renderer, unmount } = await mount();
    await openGuardrailsTab(renderer);

    const [unfiltered] = renderer.root.findAllByType('EmptyState');
    expect(unfiltered?.props.title).toBe(i18n.t('organization.requestLogs.guardrails.emptyTitle'));
    expect(unfiltered?.props.description).toBe(
      i18n.t('organization.requestLogs.guardrails.emptyDescription', {
        hours: ENKRYPT_USAGE_WINDOW_HOURS,
      })
    );
    expect(unfiltered?.props.action).toBeUndefined();

    await act(() => {
      (chip(renderer, i18n.t('codeReviewer.reviewDetail.decision')).props.onPress as () => void)();
    });
    const outcomeMenu = defined(visibleMenu(renderer), 'outcome menu');
    await act(() => {
      (outcomeMenu.props.onSelect as (index: number) => void)(3);
    });
    expect(enkryptQuery.filters.at(-1)?.outcome).toBe('blocked');

    const [filtered] = renderer.root.findAllByType('EmptyState');
    expect(filtered?.props.title).toBe(
      i18n.t('organization.requestLogs.guardrails.emptyFilteredTitle')
    );
    expect(filtered?.props.description).toBe(
      i18n.t('organization.requestLogs.guardrails.emptyFilteredDescription')
    );
    const action = defined(
      filtered?.props.action as ReactElement<{ label: string; onPress: () => void }> | undefined,
      'clear filters action'
    );
    expect(action.props.label).toBe(i18n.t('common.clearFilters'));
    await act(() => {
      action.props.onPress();
    });
    expect(enkryptQuery.filters.at(-1)?.outcome).toBeUndefined();
    unmount();
  });

  it('filters by outcome, direction, and active users sorted by name or email with a fallback', async () => {
    enableGuardrails([
      { id: 'user-zoe', name: 'Zoe', email: 'zoe@example.com', status: 'active' },
      { id: 'user-alice', name: null, email: 'alice@example.com', status: 'active' },
      { id: 'user-bob', name: 'Bob', email: 'bob@example.com', status: 'invited' },
    ]);
    enkryptQuery.data = [];
    const { renderer, unmount } = await mount();
    await openGuardrailsTab(renderer);

    await act(() => {
      (
        chip(renderer, i18n.t('organization.requestLogs.guardrails.filterGuardrail')).props
          .onPress as () => void
      )();
    });
    const directionMenu = defined(visibleMenu(renderer), 'guardrail direction menu');
    await act(() => {
      (directionMenu.props.onSelect as (index: number) => void)(2);
    });
    expect(enkryptQuery.filters.at(-1)?.guardrail).toBe('output');

    await act(() => {
      (chip(renderer, i18n.t('agentChat.messageDetails.roleUser')).props.onPress as () => void)();
    });
    const userMenu = defined(visibleMenu(renderer), 'user menu');
    expect((userMenu.props.options as { label: string }[]).map(option => option.label)).toEqual([
      i18n.t('organization.requestLogs.guardrails.allUsers'),
      'alice@example.com',
      'Zoe',
    ]);
    await act(() => {
      (userMenu.props.onSelect as (index: number) => void)(2);
    });
    expect(enkryptQuery.filters.at(-1)?.userId).toBe('user-zoe');

    // A selected id that leaves the active member list stays available as a fallback.
    enableGuardrails([
      { id: 'user-alice', name: null, email: 'alice@example.com', status: 'active' },
    ]);
    await act(() => {
      (chip(renderer, i18n.t('codeReviewer.reviewDetail.decision')).props.onPress as () => void)();
    });
    const decisionMenu = defined(visibleMenu(renderer), 'outcome menu');
    await act(() => {
      (decisionMenu.props.onSelect as (index: number) => void)(0);
    });
    await act(() => {
      (chip(renderer, i18n.t('agentChat.messageDetails.roleUser')).props.onPress as () => void)();
    });
    const fallbackMenu = defined(visibleMenu(renderer), 'fallback user menu');
    expect((fallbackMenu.props.options as { label: string }[]).map(option => option.label)).toEqual(
      [i18n.t('organization.requestLogs.guardrails.allUsers'), 'alice@example.com', 'user-zoe']
    );
    unmount();
  });

  it('steps Guardrails pages by 24 hours and stops at the history bound', async () => {
    expect(ENKRYPT_USAGE_WINDOW_HOURS).toBe(24);
    enableGuardrails();
    enkryptQuery.data = [];
    const { renderer, unmount } = await mount();
    await openGuardrailsTab(renderer);

    const windowEndMs = Date.parse(enkryptQuery.filters.at(-1)?.startTime ?? '');
    const nextDay = new Date(windowEndMs - ENKRYPT_WINDOW_MS);
    const range = texts(renderer).find(
      text =>
        text.includes(
          formatDate(nextDay, i18n.language, { weekday: 'short', month: 'short', day: 'numeric' })
        ) &&
        text.includes(
          formatDate(new Date(windowEndMs), i18n.language, {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
          })
        )
    );
    expect(range).toBeDefined();

    const olderLabel = i18n.t('organization.requestLogs.guardrails.older');
    const older = renderer.root
      .findAllByType('Button')
      .find(node => node.props.accessibilityLabel === olderLabel);
    expect(older).toBeDefined();
    expect(older?.props.disabled).toBe(false);
    const pressOlder = older ? handlerOf(older, 'onPress') : undefined;
    expect(pressOlder).toBeDefined();

    const anchor = Date.parse(enkryptQuery.filters.at(-1)?.startTime ?? '');
    await act(() => {
      pressOlder?.();
    });
    expect(anchor - Date.parse(enkryptQuery.filters.at(-1)?.startTime ?? '')).toBe(
      ENKRYPT_WINDOW_MS
    );
    act(() => {
      for (let step = 1; step < STEPS_TO_GUARDRAILS_HISTORY_BOUND; step += 1) {
        pressOlder?.();
      }
    });
    expect(older?.props.disabled).toBe(true);

    const [empty] = renderer.root.findAllByType('EmptyState');
    expect(empty?.props.title).toBe(i18n.t('organization.requestLogs.guardrails.emptyTitle'));
    expect(empty?.props.description).toBe(
      i18n.t('organization.requestLogs.guardrails.emptyBoundDescription')
    );
    unmount();
  });

  it('renders every populated row field and the guardrail truncation notice', async () => {
    enableGuardrails();
    enkryptQuery.data = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        created_at: '2026-12-29T11:00:00.000Z',
        user: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' },
        session_id: 'session-fixture-1',
        request_id: '00000000-0000-4000-8000-000000000031',
        requested_model: 'anthropic/claude-sonnet-4',
        outcome: 'flagged',
        fired_detectors: ['injection_attack'],
        guardrail: 'input',
        charged_microdollars: 4_800,
        latency_ms: 86,
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        created_at: '2026-12-29T10:00:00.000Z',
        user: { id: 'user-2', name: 'Grace Hopper', email: 'grace@example.com' },
        session_id: null,
        request_id: null,
        requested_model: 'openai/gpt-5',
        outcome: 'blocked',
        fired_detectors: [],
        guardrail: 'output',
        charged_microdollars: 1_000,
        latency_ms: 320,
      },
    ];
    const { renderer, unmount } = await mount();
    await openGuardrailsTab(renderer);

    const painted = texts(renderer);
    expect(painted).toContain('anthropic/claude-sonnet-4');
    expect(painted).toContain('Ada Lovelace');
    expect(painted).toContain('$0.0048');
    expect(painted).toContain(i18n.t('organization.requestLogs.guardrails.outcomes.flagged'));
    expect(painted).toContain(i18n.t('organization.auditLog.detail.dataCollection.denied'));
    expect(painted).toContain(i18n.t('agentChat.messageDetails.input'));
    expect(painted).toContain(i18n.t('organizationGuardrails.detector.promptInjection.label'));
    expect(painted.some(text => text.includes('86 milliseconds'))).toBe(true);
    expect(painted).toContain('session-fixture-1');
    unmount();

    enkryptQuery.data = enkryptEntries(REQUEST_LOGS_LIMIT);
    const capped = await mount();
    await openGuardrailsTab(capped.renderer);
    expect(texts(capped.renderer)).toContain(
      i18n.t('organization.requestLogs.guardrails.truncated')
    );
    capped.unmount();
  });

  it('pulls to refresh on Guardrails empty, error, and list states', async () => {
    enableGuardrails();

    enkryptQuery.data = [];
    const empty = await mount();
    await openGuardrailsTab(empty.renderer);
    const [emptyScroller] = empty.renderer.root.findAllByType('TabScreenScrollView');
    if (!emptyScroller) {
      throw new Error('the empty Guardrails window rendered no scroller');
    }
    await act(async () => {
      pullControl(emptyScroller).props.onRefresh();
      await Promise.resolve();
    });
    expect(enkryptQuery.refetch).toHaveBeenCalledTimes(1);
    empty.unmount();

    enkryptQuery.refetch.mockClear();
    enkryptQuery.data = undefined;
    enkryptQuery.error = new TypeError('Network request failed');
    const failed = await mount();
    await openGuardrailsTab(failed.renderer);
    const [errorScroller] = failed.renderer.root.findAllByType('TabScreenScrollView');
    if (!errorScroller) {
      throw new Error('the failed Guardrails window rendered no scroller');
    }
    await act(async () => {
      pullControl(errorScroller).props.onRefresh();
      await Promise.resolve();
    });
    expect(enkryptQuery.refetch).toHaveBeenCalledTimes(1);
    failed.unmount();

    enkryptQuery.refetch.mockClear();
    enkryptQuery.error = null;
    enkryptQuery.data = enkryptEntries(2);
    const list = await mount();
    await openGuardrailsTab(list.renderer);
    const [flashList] = list.renderer.root.findAllByType('FlashList');
    if (!flashList) {
      throw new Error('the Guardrails rows rendered no list');
    }
    await act(async () => {
      pullControl(flashList).props.onRefresh();
      await Promise.resolve();
    });
    expect(enkryptQuery.refetch).toHaveBeenCalledTimes(1);
    list.unmount();
  });
});
