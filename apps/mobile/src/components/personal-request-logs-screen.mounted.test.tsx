/* eslint-disable max-lines -- one mounted suite covers the personal screen's states, paging, truncation, pull and detail sheet */

import {
  REQUEST_LOGS_LIMIT,
  REQUEST_LOGS_START_TIME_MAX_AGE_DAYS,
  REQUEST_LOGS_WINDOW_HOURS,
} from '@kilocode/app-shared/organizations';
import { createElement, type ElementType, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { WINDOW_MS } from './organization/request-log-window';
import { PersonalRequestLogsScreen, PersonalRequestLogsView } from './personal-request-logs-screen';

const STEPS_TO_HISTORY_BOUND = Math.ceil(
  (REQUEST_LOGS_START_TIME_MAX_AGE_DAYS * 24 - 1) / REQUEST_LOGS_WINDOW_HOURS
);

const logsQuery = vi.hoisted(() => ({
  startTimes: [] as (string | undefined)[],
  data: undefined as unknown,
  error: null as unknown,
  isFetching: false,
  dataUpdatedAt: 0,
  version: 0,
  listeners: new Set<() => void>(),
  refetch: vi.fn(),
}));

type LogsPatch = Partial<Pick<typeof logsQuery, 'data' | 'error' | 'isFetching' | 'dataUpdatedAt'>>;

function publishLogs(patch: LogsPatch) {
  Object.assign(logsQuery, patch);
  logsQuery.version += 1;
  for (const listener of logsQuery.listeners) {
    listener();
  }
}

vi.mock('@/lib/hooks/use-personal-request-logs', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => {
    logsQuery.listeners.add(listener);
    return () => {
      logsQuery.listeners.delete(listener);
    };
  };
  const getVersion = () => logsQuery.version;
  return {
    usePersonalRequestLogs: (startTime: string | undefined) => {
      logsQuery.startTimes.push(startTime);
      useSyncExternalStore(subscribe, getVersion);
      return {
        data: logsQuery.data,
        error: logsQuery.error,
        isFetching: logsQuery.isFetching,
        dataUpdatedAt: logsQuery.dataUpdatedAt,
        refetch: logsQuery.refetch,
      };
    },
  };
});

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

vi.mock('@/components/tab-screen', async () => {
  const { createElement: h } = await import('react');
  return {
    useTabBarBottomPadding: () => 0,
    TabScreenScrollView: (props: { children?: unknown }) => h('TabScreenScrollView', props),
  };
});

vi.mock('@/lib/screen-insets', () => ({ useSideInsetStyle: () => undefined }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: 'black' }),
  useMutedDisabledInk: () => '#999999',
}));

vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Lock: 'Lock',
  Logs: 'Logs',
  RotateCcw: 'RotateCcw',
  SearchX: 'SearchX',
  ServerCrash: 'ServerCrash',
  WifiOff: 'WifiOff',
}));

vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
  DirectionalArrowRight: 'DirectionalArrowRight',
  DirectionalLogs: 'DirectionalLogs',
}));

vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));

vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));

vi.mock('@/components/organization/request-logs-skeleton', () => ({
  RequestLogsSkeleton: 'RequestLogsSkeleton',
}));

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

vi.mock('@/components/ui/card', async () => {
  const { createElement: h } = await import('react');
  return {
    Card: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Card', props, props.children as never),
  };
});

vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Text', props, props.children as never),
  };
});

vi.mock('@/components/ui/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Sheet', props, props.children as never),
  };
});

vi.mock('@/components/sheet-header', async () => {
  const { createElement: h } = await import('react');
  return { SheetHeader: (props: Record<string, unknown>) => h('SheetHeader', props) };
});

vi.mock('@/components/ui/row-group', async () => {
  const { createElement: h } = await import('react');
  return {
    RowGroup: (props: Record<string, unknown> & { children?: unknown }) =>
      h('RowGroup', props, props.children as never),
  };
});

vi.mock('@/components/ui/kv-row', async () => {
  const { createElement: h } = await import('react');
  return { KvRow: (props: Record<string, unknown>) => h('KvRow', props) };
});

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

type Entry = {
  id: string;
  created_at: string;
  user: { id: string; name: string; email: string };
  model: string;
  provider: string;
  user_agent_name: string;
  cost_microdollars: number;
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  is_user_byok: boolean | null;
  has_error: boolean;
  project_id: string | null;
  feature: string | null;
  latency_ms: number | null;
  generation_time_ms: number | null;
};

function entries(count: number, overrides: Partial<Entry> = {}): Entry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `log-${index}`,
    created_at: '2026-01-01T10:00:00.000Z',
    user: { id: 'user-1', name: 'Personal User', email: 'personal@example.com' },
    model: 'anthropic/claude-sonnet-4',
    provider: 'Anthropic',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 1_000_000,
    input_tokens: 1234,
    output_tokens: 567,
    cache_hit_tokens: 320,
    is_user_byok: index === 0,
    has_error: false,
    project_id: null,
    feature: null,
    latency_ms: null,
    generation_time_ms: null,
    ...overrides,
  }));
}

function mount() {
  return renderWithProviders(createElement(PersonalRequestLogsScreen));
}

type Handler = () => void;

type PullControl = ReactElement<{ refreshing: boolean; onRefresh: () => void }>;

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

function buttonByLabel(root: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return root.findAllByType('Button').find(node => node.props.accessibilityLabel === label);
}

function pullControl(host: ReactTestInstance): PullControl {
  const control = host.props.refreshControl as PullControl | undefined;
  if (!control) {
    throw new Error(`${String(host.type)} rendered no pull control`);
  }
  return control;
}

const KV_ROW = 'KvRow' as ElementType;

function kvValue(root: ReactTestInstance, label: string): unknown {
  const rows = root.findAll(node => node.type === KV_ROW && node.props.label === label);
  if (rows.length !== 1) {
    throw new Error(`expected one ${label} row, found ${rows.length}`);
  }
  return rows[0]?.props.value;
}

beforeEach(() => {
  logsQuery.startTimes = [];
  logsQuery.data = undefined;
  logsQuery.error = null;
  logsQuery.isFetching = false;
  logsQuery.dataUpdatedAt = 0;
  logsQuery.listeners.clear();
  logsQuery.refetch.mockReset();
  logsQuery.refetch.mockResolvedValue({ isError: false });
  vi.mocked(announcingToast.error).mockClear();
});

describe('PersonalRequestLogsScreen', () => {
  it('holds row skeletons while the window loads', async () => {
    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('RequestLogsSkeleton')).toHaveLength(1);
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
    unmount();
  });

  it('shows the reusable empty state with the older-hour hint and the history bound', async () => {
    logsQuery.data = [];
    const { renderer, unmount } = await mount();

    const [empty] = renderer.root.findAllByType('EmptyState');
    expect(empty?.props.title).toBe(i18n.t('organization.requestLogs.emptyTitle'));
    expect(empty?.props.description).toBe(i18n.t('organization.requestLogs.emptyDescription'));

    const older = buttonByLabel(renderer.root, i18n.t('organization.requestLogs.older'));
    expect(older?.props.disabled).toBe(false);
    const pressOlder = older ? handlerOf(older, 'onPress') : undefined;
    act(() => {
      for (let step = 0; step < STEPS_TO_HISTORY_BOUND; step += 1) {
        pressOlder?.();
      }
    });
    expect(
      buttonByLabel(renderer.root, i18n.t('organization.requestLogs.older'))?.props.disabled
    ).toBe(true);
    const [bounded] = renderer.root.findAllByType('EmptyState');
    expect(bounded?.props.description).toBe(
      i18n.t('organization.requestLogs.emptyBoundDescription')
    );
    unmount();
  });

  it('offers a retry for a retryable server failure and no retry for FORBIDDEN or BAD_REQUEST', async () => {
    logsQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'boom' } };
    const retryable = await mount();
    const [retryError] = retryable.renderer.root.findAllByType('QueryError');
    expect(retryError?.props.variant).toBe('server');
    expect(retryError?.props.title).toBe(i18n.t('personalRequestLogs.loadErrorTitle'));
    expect(retryError?.props.message).toBe(i18n.t('personalRequestLogs.loadErrorMessage'));
    const retry = retryError ? handlerOf(retryError, 'onRetry') : undefined;
    expect(retry).toBeDefined();
    await act(() => {
      retry?.();
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    retryable.unmount();

    logsQuery.error = { data: { code: 'FORBIDDEN', message: 'not allowed' } };
    const forbidden = await mount();
    const [denied] = forbidden.renderer.root.findAllByType('PermissionDenied');
    expect(denied?.props.description).toBe(i18n.t('personalRequestLogs.permissionDenied'));
    expect(forbidden.renderer.root.findAllByType('QueryError')).toHaveLength(0);
    expect(
      buttonByLabel(forbidden.renderer.root, i18n.t('organization.requestLogs.older'))
    ).toBeUndefined();
    forbidden.unmount();

    logsQuery.error = { data: { code: 'BAD_REQUEST', message: 'bad input' } };
    const terminal = await mount();
    const [terminalError] = terminal.renderer.root.findAllByType('QueryError');
    expect(terminalError?.props.variant).toBe('server');
    expect(terminalError?.props.message).toBe(i18n.t('personalRequestLogs.loadErrorMessage'));
    expect(terminalError?.props.onRetry).toBeUndefined();
    terminal.unmount();
  });

  it('renders personal rows without the user label and opens the detail sheet on press', async () => {
    const entry = entries(1, {
      feature: 'chat',
      project_id: 'project-1',
      latency_ms: 250,
      generation_time_ms: 1500,
      cache_hit_tokens: 320,
      is_user_byok: true,
      has_error: false,
    })[0];
    logsQuery.data = entry ? [entry] : [];
    const { renderer, unmount } = await mount();

    const painted = texts(renderer);
    expect(painted).toContain('anthropic/claude-sonnet-4');
    expect(painted).toContain('Anthropic');
    expect(painted).not.toContain('Personal User');
    expect(renderer.root.findAllByType('Sheet')).toHaveLength(0);

    const [pressable] = renderer.root.findAllByType('Pressable');
    expect(pressable).toBeDefined();
    act(() => {
      handlerOf(pressable as ReactTestInstance, 'onPress')?.();
    });

    const [sheet] = renderer.root.findAllByType('Sheet');
    expect(sheet?.props.visible).toBe(true);
    const header = renderer.root.findAllByType('SheetHeader')[0];
    if (!header) {
      throw new Error('expected a request detail header');
    }
    expect(header.props.variant).toBe('close');
    expect(header.props.title).toBe(i18n.t('personalRequestLogs.detailTitle'));

    expect(kvValue(renderer.root, i18n.t('common.model'))).toBe('anthropic/claude-sonnet-4');
    expect(kvValue(renderer.root, i18n.t('agentChat.contextUsage.provider'))).toBe('Anthropic');
    expect(kvValue(renderer.root, i18n.t('common.cost'))).toBe('$1.00');
    expect(kvValue(renderer.root, i18n.t('organization.requestLogs.byok'))).toBe(
      i18n.t('securityAgent.analysis.yes')
    );
    expect(kvValue(renderer.root, i18n.t('organization.usageStats.inputTokens'))).toBe('1,234');
    expect(kvValue(renderer.root, i18n.t('organization.usageStats.outputTokens'))).toBe('567');
    expect(kvValue(renderer.root, i18n.t('personalRequestLogs.detail.cacheHitTokens'))).toBe('320');
    expect(kvValue(renderer.root, i18n.t('personalRequestLogs.detail.latency'))).toBe('250 ms');
    expect(kvValue(renderer.root, i18n.t('personalRequestLogs.detail.generationTime'))).toBe(
      '1.50 s'
    );
    expect(kvValue(renderer.root, i18n.t('agentChat.partDetail.diagnosticError'))).toBe(
      i18n.t('securityAgent.analysis.no')
    );
    expect(kvValue(renderer.root, i18n.t('usage.filters.dimensions.feature'))).toBe('chat');
    expect(kvValue(renderer.root, i18n.t('agentChat.sessionFilter.project'))).toBe('project-1');
    expect(kvValue(renderer.root, i18n.t('personalRequestLogs.detail.userAgent'))).toBe(
      'Kilo Code'
    );
    expect(kvValue(renderer.root, i18n.t('personalRequestLogs.detail.requestId'))).toBe('log-0');
    expect(String(kvValue(renderer.root, i18n.t('personalRequestLogs.detail.timestamp')))).not.toBe(
      '—'
    );

    act(() => {
      (header.props.onDone as () => void)();
    });
    expect(renderer.root.findAllByType('Sheet')).toHaveLength(0);
    unmount();
  });

  it('steps a window at a time and never moves forward past the current hour', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();

    const older = buttonByLabel(renderer.root, i18n.t('organization.requestLogs.older'));
    const newer = buttonByLabel(renderer.root, i18n.t('organization.requestLogs.newer'));
    expect(newer?.props.disabled).toBe(true);
    expect(logsQuery.startTimes.at(-1)).toBeUndefined();

    const anchor = renderer.root.findByType(PersonalRequestLogsView).props.anchorMs as number;
    await act(() => {
      if (older) {
        handlerOf(older, 'onPress')?.();
      }
    });
    const previous = Date.parse(logsQuery.startTimes.at(-1) ?? '');
    expect(anchor - previous).toBe(WINDOW_MS);

    const stepBack = buttonByLabel(renderer.root, i18n.t('organization.requestLogs.newer'));
    expect(stepBack?.props.disabled).toBe(false);
    await act(() => {
      if (stepBack) {
        handlerOf(stepBack, 'onPress')?.();
      }
    });
    expect(logsQuery.startTimes.at(-1)).toBeUndefined();
    expect(
      buttonByLabel(renderer.root, i18n.t('organization.requestLogs.newer'))?.props.disabled
    ).toBe(true);
    unmount();
  });

  it('shows the truncation notice for a full window', async () => {
    logsQuery.data = entries(REQUEST_LOGS_LIMIT);
    const { renderer, unmount } = await mount();

    expect(texts(renderer)).toContain(i18n.t('organization.requestLogs.truncated'));
    unmount();
  });

  it('advances the newest window when a pull-to-refresh read succeeds', async () => {
    logsQuery.data = entries(1);
    const mountedAt = Date.UTC(2026, 11, 29, 12, 0, 0);
    const refreshedAt = mountedAt + WINDOW_MS;
    logsQuery.dataUpdatedAt = mountedAt;
    const now = vi.spyOn(Date, 'now').mockReturnValue(mountedAt);
    try {
      const { renderer, unmount } = await mount();
      expect(renderer.root.findByType(PersonalRequestLogsView).props.windowEndMs).toBe(mountedAt);
      logsQuery.refetch.mockImplementation(() => {
        publishLogs({ dataUpdatedAt: refreshedAt });
        return Promise.resolve({ isError: false });
      });

      const [list] = renderer.root.findAllByType('FlashList');
      const control = pullControl(list as ReactTestInstance);
      now.mockReturnValue(refreshedAt);
      await act(async () => {
        control.props.onRefresh();
        await Promise.resolve();
      });

      const view = renderer.root.findByType(PersonalRequestLogsView);
      expect(view.props.windowEndMs).toBe(refreshedAt);
      expect(view.props.anchorMs).toBe(refreshedAt);
      expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      now.mockRestore();
    }
  });

  it('re-anchors the newest window to the response time of a background refetch', async () => {
    logsQuery.data = entries(1);
    const mountedAt = Date.UTC(2026, 11, 29, 12, 0, 0);
    const refreshedAt = mountedAt + 3 * WINDOW_MS;
    logsQuery.dataUpdatedAt = mountedAt;
    const now = vi.spyOn(Date, 'now').mockReturnValue(mountedAt);
    try {
      const { renderer, unmount } = await mount();
      expect(renderer.root.findByType(PersonalRequestLogsView).props.windowEndMs).toBe(mountedAt);

      act(() => {
        publishLogs({ dataUpdatedAt: refreshedAt });
      });

      const view = renderer.root.findByType(PersonalRequestLogsView);
      expect(view.props.windowEndMs).toBe(refreshedAt);
      expect(view.props.anchorMs).toBe(refreshedAt);
      const older = buttonByLabel(renderer.root, i18n.t('organization.requestLogs.older'));
      await act(() => {
        if (older) {
          handlerOf(older, 'onPress')?.();
        }
      });
      expect(Date.parse(logsQuery.startTimes.at(-1) ?? '')).toBe(refreshedAt - WINDOW_MS);
      unmount();
    } finally {
      now.mockRestore();
    }
  });

  it('keeps the newest window anchored until a pull-to-refresh read succeeds', async () => {
    logsQuery.data = entries(1);
    const mountedAt = Date.UTC(2026, 11, 29, 12, 0, 0);
    const refreshedAt = mountedAt + WINDOW_MS;
    logsQuery.dataUpdatedAt = mountedAt;
    const now = vi.spyOn(Date, 'now').mockReturnValue(mountedAt);
    let settle: ((result: { isError: boolean }) => void) | undefined = undefined;
    logsQuery.refetch.mockImplementation(
      () =>
        new Promise(resolve => {
          settle = resolve;
        })
    );
    try {
      const { renderer, unmount } = await mount();
      const [list] = renderer.root.findAllByType('FlashList');
      const control = pullControl(list as ReactTestInstance);
      now.mockReturnValue(refreshedAt);
      await act(async () => {
        control.props.onRefresh();
        await Promise.resolve();
      });

      const pending = renderer.root.findByType(PersonalRequestLogsView);
      expect(pending.props.windowEndMs).toBe(mountedAt);
      expect(pending.props.anchorMs).toBe(mountedAt);

      await act(async () => {
        settle?.({ isError: true });
        await Promise.resolve();
      });

      const settled = renderer.root.findByType(PersonalRequestLogsView);
      expect(settled.props.windowEndMs).toBe(mountedAt);
      expect(settled.props.anchorMs).toBe(mountedAt);
      expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.couldNotRefresh'));
      unmount();
    } finally {
      now.mockRestore();
    }
  });

  it('keeps an older window in place when pulling to refresh it', async () => {
    logsQuery.data = entries(1);
    const mountedAt = Date.UTC(2026, 11, 29, 12, 0, 0);
    const now = vi.spyOn(Date, 'now').mockReturnValue(mountedAt);
    try {
      const { renderer, unmount } = await mount();
      const older = buttonByLabel(renderer.root, i18n.t('organization.requestLogs.older'));
      await act(() => {
        if (older) {
          handlerOf(older, 'onPress')?.();
        }
      });
      const before = renderer.root.findByType(PersonalRequestLogsView).props;
      const [list] = renderer.root.findAllByType('FlashList');
      const control = pullControl(list as ReactTestInstance);
      now.mockReturnValue(mountedAt + WINDOW_MS);
      await act(async () => {
        control.props.onRefresh();
        await Promise.resolve();
      });

      const after = renderer.root.findByType(PersonalRequestLogsView).props;
      expect(after.windowEndMs).toBe(before.windowEndMs);
      expect(after.anchorMs).toBe(before.anchorMs);
      expect(logsQuery.startTimes.at(-1)).toBe(
        new Date(before.windowEndMs as number).toISOString()
      );
      expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      now.mockRestore();
    }
  });

  it('refetches on pull to refresh and announces a failed pull', async () => {
    logsQuery.data = entries(1);
    logsQuery.refetch.mockResolvedValue({ isError: true });
    const { renderer, unmount } = await mount();

    const [list] = renderer.root.findAllByType('FlashList');
    expect(list).toBeDefined();
    const control = pullControl(list as ReactTestInstance);
    await act(async () => {
      control.props.onRefresh();
      await Promise.resolve();
    });

    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.couldNotRefresh'));
    unmount();
  });
});
