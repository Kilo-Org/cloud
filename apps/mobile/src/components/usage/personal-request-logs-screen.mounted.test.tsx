/* eslint-disable max-lines -- one mounted suite covers the personal request-log states, paging and filters */
import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { WINDOW_MS } from '@/components/organization/request-log-window';
import { PersonalRequestLogsScreen } from './personal-request-logs-screen';

const logsQuery = vi.hoisted(() => ({
  calls: [] as (Record<string, unknown> & { startTime: string })[],
  data: undefined as unknown,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

vi.mock('@/lib/hooks/use-personal-request-logs', () => ({
  usePersonalRequestLogs: (filters: Record<string, unknown> & { startTime: string }) => {
    logsQuery.calls.push(filters);
    return {
      data: logsQuery.data,
      error: logsQuery.error,
      isFetching: logsQuery.isFetching,
      refetch: logsQuery.refetch,
    };
  },
}));

// Native list and sheet stubs render the data, footer and sheet children they
// receive, so the suite drives the screen's own JSX rather than native views.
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

vi.mock('@/components/detail-screen', async () => {
  const { createElement: h } = await import('react');
  return {
    DetailScreenScrollView: (props: { children?: unknown }) => h('DetailScreenScrollView', props),
  };
});

vi.mock('@/components/ui/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: (props: { visible?: boolean; children?: unknown }) =>
      props.visible ? h('Sheet', props, props.children as never) : null,
  };
});

vi.mock('@/components/sheet-header', async () => {
  const { createElement: h } = await import('react');
  return { SheetHeader: (props: Record<string, unknown>) => h('SheetHeader', props) };
});

vi.mock('@/components/ui/form-field', async () => {
  const { createElement: h } = await import('react');
  return { FormField: (props: Record<string, unknown>) => h('FormField', props) };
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

vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/icons', () => ({ SlidersHorizontal: 'SlidersHorizontal' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
  DirectionalArrowRight: 'DirectionalArrowRight',
  DirectionalLogs: 'DirectionalLogs',
}));

vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return { EmptyState: (props: Record<string, unknown>) => h('EmptyState', props) };
});

vi.mock('@/components/query-error', async () => {
  const { createElement: h } = await import('react');
  return { QueryError: (props: Record<string, unknown>) => h('QueryError', props) };
});

vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return { ScreenHeader: (props: Record<string, unknown>) => h('ScreenHeader', props) };
});

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: 'black' }),
  useMutedDisabledInk: () => '#999999',
}));

vi.mock('@/lib/screen-insets', () => ({
  useSideInsetStyle: () => undefined,
  useDetailScreenBottomPadding: () => 0,
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { error: vi.fn() } }));

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
}));

function entries(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `log-${index}`,
    created_at: '2026-12-29T10:00:00.000Z',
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
    project_id: index === 0 ? 'project-alpha' : null,
    feature: null,
    latency_ms: null,
    generation_time_ms: null,
  }));
}

function mount() {
  return renderWithProviders(createElement(PersonalRequestLogsScreen));
}

type Handler = () => void;

function handlerOf(
  node: ReactTestInstance,
  name: 'onPress' | 'onRetry' | 'onDone'
): Handler | undefined {
  const handler: unknown = node.props[name];
  return typeof handler === 'function' ? (handler as Handler) : undefined;
}

function texts(renderer: { root: ReactTestInstance }): string[] {
  return renderer.root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

function pullControl(
  host: ReactTestInstance
): ReactElement<{ refreshing: boolean; onRefresh: () => void }> {
  const control = host.props.refreshControl as
    | ReactElement<{ refreshing: boolean; onRefresh: () => void }>
    | undefined;
  if (!control) {
    throw new Error(`${String(host.type)} rendered no pull control`);
  }
  return control;
}

beforeEach(() => {
  logsQuery.calls = [];
  logsQuery.data = undefined;
  logsQuery.error = null;
  logsQuery.isFetching = false;
  logsQuery.refetch.mockClear();
  logsQuery.refetch.mockResolvedValue({ isError: false });
  vi.mocked(announcingToast.error).mockClear();
});

describe('PersonalRequestLogsScreen', () => {
  it('holds row skeletons while a window loads', async () => {
    const { renderer, unmount } = await mount();

    expect(renderer.root.findAllByType('Skeleton').length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(0);
    unmount();
  });

  it('offers a retry for a server failure and names the connection offline', async () => {
    logsQuery.error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'boom' } };
    const { renderer, unmount } = await mount();

    const [error] = renderer.root.findAllByType('QueryError');
    expect(error?.props.variant).toBe('server');
    expect(error?.props.message).toBe("Couldn't load request logs.");
    await act(() => {
      if (error) {
        handlerOf(error, 'onRetry')?.();
      }
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('shows the empty hour state with the older-hour pointer', async () => {
    logsQuery.data = [];
    const { renderer, unmount } = await mount();

    const [empty] = renderer.root.findAllByType('EmptyState');
    expect(empty?.props.title).toBe('No requests in this hour');
    expect(empty?.props.description).toBe('Use Older hour to see earlier requests.');
    unmount();
  });

  it('renders personal rows without the redundant user line and with the project', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();

    const painted = texts(renderer);
    expect(painted).toContain('anthropic/claude-sonnet-4');
    expect(painted).toContain('Anthropic');
    expect(painted).toContain('project-alpha');
    expect(painted).toContain('$1.00');
    expect(painted).toContain('BYOK');
    expect(painted).not.toContain('Owner');
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(1);
    unmount();
  });

  it('steps hour windows without passing the current hour', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();

    const anchor = Date.parse(logsQuery.calls.at(-1)?.startTime ?? '');
    const buttons = renderer.root.findAllByType('Button');
    const older = buttons.find(node => node.props.accessibilityLabel === 'Older hour');
    const newer = buttons.find(node => node.props.accessibilityLabel === 'Newer hour');
    expect(newer?.props.disabled).toBe(true);
    expect(older?.props.disabled).toBe(false);

    await act(() => {
      if (older) {
        handlerOf(older, 'onPress')?.();
      }
    });
    expect(anchor - Date.parse(logsQuery.calls.at(-1)?.startTime ?? '')).toBe(WINDOW_MS);
    unmount();
  });

  it('applies every filter from the sheet and shows the filtered empty copy', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();

    const open = renderer.root
      .findAllByType('Button')
      .find(node => node.props.testID === 'request-logs-open-filters');
    await act(() => {
      if (open) {
        handlerOf(open, 'onPress')?.();
      }
    });
    const fields = renderer.root.findAllByType('FormField');
    const model = fields.find(node => node.props.testID === 'request-logs-model-prefix');
    const project = fields.find(node => node.props.testID === 'request-logs-project-id');
    const pressOption = (testID: string) => {
      const option = renderer.root
        .findAllByType('Button')
        .find(node => node.props.testID === testID);
      act(() => {
        if (option) {
          handlerOf(option, 'onPress')?.();
        }
      });
    };
    act(() => {
      (model?.props.onChangeText as ((value: string) => void) | undefined)?.('  anthropic/  ');
      (project?.props.onChangeText as ((value: string) => void) | undefined)?.('  project-alpha  ');
    });
    pressOption('request-logs-auto-model-kilo-auto/efficient');
    pressOption('request-logs-task-type-implementation');
    pressOption('request-logs-subtask-feature_development');

    const [header] = renderer.root.findAllByType('SheetHeader');
    await act(() => {
      if (header) {
        handlerOf(header, 'onDone')?.();
      }
    });
    expect(logsQuery.calls.at(-1)).toMatchObject({
      modelPrefix: 'anthropic/',
      projectId: 'project-alpha',
      autoModel: 'kilo-auto/efficient',
      taskType: 'implementation',
      subtask: 'feature_development',
    });

    // A state update re-renders the screen with the active filters and an
    // empty hour, which names the filters as the reason no rows show.
    logsQuery.data = [];
    const older = renderer.root
      .findAllByType('Button')
      .find(node => node.props.accessibilityLabel === 'Older hour');
    await act(() => {
      if (older) {
        handlerOf(older, 'onPress')?.();
      }
    });
    const [empty] = renderer.root.findAllByType('EmptyState');
    expect(empty?.props.title).toBe('No matching requests');
    expect(empty?.props.description).toBe(
      'Try different filters or use Older hour to see earlier requests.'
    );
    unmount();
  });

  it('pulls to refresh from the list and announces a failed pull', async () => {
    logsQuery.data = entries(1);
    const { renderer, unmount } = await mount();

    const [list] = renderer.root.findAllByType('FlashList');
    if (!list) {
      throw new Error('the rows were not handed to the list');
    }
    const control = pullControl(list);
    await act(async () => {
      control.props.onRefresh();
      await Promise.resolve();
    });
    expect(logsQuery.refetch).toHaveBeenCalledTimes(1);

    logsQuery.refetch.mockResolvedValue({ isError: true });
    await act(async () => {
      pullControl(list).props.onRefresh();
      await Promise.resolve();
    });
    expect(announcingToast.error).toHaveBeenCalledWith(i18n.t('common.couldNotRefresh'));
    unmount();
  });
});
