/* eslint-disable max-lines -- one mounted suite covers the sheet surface, drafts, search and four member states */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';

import {
  AUTO_MODEL_OPTIONS,
  EMPTY_ORG_REQUEST_LOG_FILTERS,
  type OrgRequestLogFilters,
  type OrgRequestLogMember,
} from './request-log-filters';
import {
  RequestLogFiltersSheet,
  RequestLogFiltersSheetView,
  type RequestLogMembersState,
} from './request-log-filters-sheet';

const membersQuery = vi.hoisted(() => ({
  data: undefined as { members: readonly OrgRequestLogMember[] } | undefined,
  isPending: false,
  isError: false,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

const windowState = vi.hoisted(() => ({ height: 800, width: 390 }));
const insetsState = vi.hoisted(() => ({ top: 24, bottom: 34, left: 0, right: 0 }));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => insetsState,
}));
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({
    fontScale: 1,
    height: windowState.height,
    scale: 2,
    width: windowState.width,
  }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Sheet', props, props.children as never),
  };
});
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', async () => {
  const { createElement: h } = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Button', props, props.children as never),
  };
});
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({ SearchX: 'SearchX', Users: 'Users' }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgWithMembers: () => membersQuery,
}));

const MEMBERS: readonly OrgRequestLogMember[] = [
  { id: 'member-2', status: 'active', name: 'Ada Lovelace', email: 'ada@example.com' },
  { id: 'member-1', status: 'active', name: '', email: 'grace@example.com' },
  { id: 'member-3', status: 'invited', name: 'Invited User', email: 'invited@example.com' },
];

type ViewProps = Readonly<{
  visible?: boolean;
  onClose?: () => void;
  onApply?: (filters: OrgRequestLogFilters) => void;
  filters?: OrgRequestLogFilters;
  members?: RequestLogMembersState;
  initialSubview?: 'main' | 'member' | 'subtask';
}>;

function viewProps(overrides: ViewProps = {}) {
  return {
    visible: true,
    onClose: vi.fn<() => void>(),
    onApply: vi.fn<(filters: OrgRequestLogFilters) => void>(),
    filters: EMPTY_ORG_REQUEST_LOG_FILTERS,
    members: { kind: 'ready', members: MEMBERS } satisfies RequestLogMembersState,
    ...overrides,
  };
}

type TestCallback = (...args: unknown[]) => unknown;

function callbackOf(node: ReactTestInstance, name: string): TestCallback {
  const handler: unknown = node.props[name];
  if (typeof handler !== 'function') {
    throw new TypeError(`missing ${name} handler`);
  }
  return handler as TestCallback;
}

const type = (name: string) => (node: { type: unknown }) => Object.is(node.type, name);

function byTestId(ui: RenderWithProvidersResult, testID: string): ReactTestInstance {
  const node = ui.renderer.root.find(
    candidate => candidate.props.testID === testID && typeof candidate.type === 'string'
  );
  return node;
}

function maybeByTestId(
  ui: RenderWithProvidersResult,
  testID: string
): ReactTestInstance | undefined {
  return ui.renderer.root.findAll(
    candidate => candidate.props.testID === testID && typeof candidate.type === 'string'
  )[0];
}

function byType(ui: RenderWithProvidersResult, name: string): ReactTestInstance {
  const node = ui.renderer.root.findAll(type(name))[0];
  if (!node) {
    throw new Error(`missing ${name}`);
  }
  return node;
}

beforeEach(() => {
  membersQuery.data = undefined;
  membersQuery.isPending = false;
  membersQuery.isError = false;
  membersQuery.error = null;
  membersQuery.isFetching = false;
  membersQuery.refetch.mockClear();
  windowState.height = 800;
  windowState.width = 390;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('RequestLogFiltersSheetView', () => {
  it('renders a non-dismissible, window-bounded sheet with no snap points', async () => {
    const ui = await renderWithProviders(createElement(RequestLogFiltersSheetView, viewProps()));
    const [sheet] = ui.renderer.root.findAll(type('Sheet'));
    expect(sheet?.props.dismissGestures).toBe(false);
    expect(sheet?.props.snapPoints).toBeUndefined();
    const [scroller] = ui.renderer.root.findAll(type('ScrollView'));
    expect(scroller?.props.style).toEqual({ maxHeight: 486 });
    expect(byTestId(ui, 'org-request-logs-filter-sheet-body').props.style).toEqual({
      paddingBottom: 58,
    });
    expect(byTestId(ui, 'org-request-logs-filter-model-prefix').props.placeholder).toContain(
      isolateLtrBidiText('anthropic/')
    );
    expect(byTestId(ui, 'org-request-logs-filter-model-prefix').props.labelRole).toBe('section');
    expect(byTestId(ui, 'org-request-logs-filter-project-id').props.labelRole).toBe('section');
    ui.unmount();
  });

  it('uses a back-chevron sub-view header without the root apply action', async () => {
    const ui = await renderWithProviders(createElement(RequestLogFiltersSheetView, viewProps()));
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-member'), 'onPress')();
    });
    expect(byType(ui, 'SheetHeader').props.title).toBe(i18n.t('organization.members.roles.member'));
    expect(byType(ui, 'SheetHeader').props.cancelLabel).toBe(i18n.t('common.back'));
    expect(byType(ui, 'SheetHeader').props.backChevron).toBe(true);
    expect(byType(ui, 'SheetHeader').props.doneHidden).toBe(true);
    await act(() => {
      callbackOf(byType(ui, 'SheetHeader'), 'onCancel')();
    });
    expect(byType(ui, 'SheetHeader').props.title).toBe(
      i18n.t('organization.requestLogs.filters.title')
    );
    expect(byType(ui, 'SheetHeader').props.backChevron).toBe(false);
    expect(byType(ui, 'SheetHeader').props.doneHidden).toBe(false);
    ui.unmount();
  });

  it('keeps typed and selected drafts while switching between sub-views and applies sanitized values', async () => {
    const onApply = vi.fn<(filters: OrgRequestLogFilters) => void>();
    const onClose = vi.fn<() => void>();
    const ui = await renderWithProviders(
      createElement(RequestLogFiltersSheetView, viewProps({ onApply, onClose }))
    );

    await act(() => {
      callbackOf(
        byTestId(ui, 'org-request-logs-filter-model-prefix'),
        'onChangeText'
      )('  anthropic/  ');
      callbackOf(byTestId(ui, 'org-request-logs-filter-project-id'), 'onChangeText')('proj-1');
    });
    await act(() => {
      callbackOf(
        byTestId(ui, `org-request-logs-filter-auto-${AUTO_MODEL_OPTIONS[0].value}`),
        'onPress'
      )();
    });
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-member'), 'onPress')();
    });
    const memberRows = ui.renderer.root.findAll(type('ChoiceRow'));
    expect(memberRows.map(row => row.props.label)).toEqual([
      i18n.t('organizationGuardrails.applyToAllMembers'),
      'Ada Lovelace',
      'grace@example.com',
    ]);
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-member-member-2'), 'onPress')();
    });

    expect(byTestId(ui, 'org-request-logs-filter-model-prefix').props.defaultValue).toBe(
      '  anthropic/  '
    );
    expect(byTestId(ui, 'org-request-logs-filter-project-id').props.defaultValue).toBe('proj-1');
    expect(byTestId(ui, 'org-request-logs-filter-member').props.title).toBe('Ada Lovelace');

    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-subtask'), 'onPress')();
    });
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-subtask-bug_fixing'), 'onPress')();
    });
    expect(byTestId(ui, 'org-request-logs-filter-model-prefix').props.defaultValue).toBe(
      '  anthropic/  '
    );
    expect(byTestId(ui, 'org-request-logs-filter-subtask').props.title).toBe(
      i18n.t('organization.requestLogs.filters.subtasks.bug_fixing')
    );

    await act(() => {
      callbackOf(byType(ui, 'SheetHeader'), 'onDone')();
    });
    expect(onApply).toHaveBeenCalledWith({
      userId: 'member-2',
      modelPrefix: 'anthropic/',
      projectId: 'proj-1',
      autoModel: AUTO_MODEL_OPTIONS[0].value,
      taskType: null,
      subtask: 'bug_fixing',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('drops a NUL-containing project id on apply', async () => {
    const onApply = vi.fn<(filters: OrgRequestLogFilters) => void>();
    const ui = await renderWithProviders(
      createElement(RequestLogFiltersSheetView, viewProps({ onApply }))
    );
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-project-id'), 'onChangeText')('bad\0id');
    });
    await act(() => {
      callbackOf(byType(ui, 'SheetHeader'), 'onDone')();
    });
    expect(onApply).toHaveBeenCalledWith(EMPTY_ORG_REQUEST_LOG_FILTERS);
    ui.unmount();
  });

  it('shows row skeletons while members load', async () => {
    const ui = await renderWithProviders(
      createElement(
        RequestLogFiltersSheetView,
        viewProps({ initialSubview: 'member', members: { kind: 'loading' } })
      )
    );
    expect(ui.renderer.root.findAll(type('RowSkeleton'))).toHaveLength(5);
    expect(ui.renderer.root.findAll(type('ChoiceRow'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('SearchField'))).toHaveLength(0);
    ui.unmount();
  });

  it('shows the empty member state when the organization has no active members', async () => {
    const ui = await renderWithProviders(
      createElement(
        RequestLogFiltersSheetView,
        viewProps({
          initialSubview: 'member',
          members: { kind: 'ready', members: [] },
        })
      )
    );
    const [empty] = ui.renderer.root.findAll(type('EmptyState'));
    expect(empty?.props.title).toBe(i18n.t('organization.requestLogs.filters.memberEmptyTitle'));
    expect(ui.renderer.root.findAll(type('ChoiceRow'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('SearchField'))).toHaveLength(0);
    ui.unmount();
  });

  it('shows the member error with retry only when the failure is retryable', async () => {
    const onRetry = vi.fn<() => void>();
    const ui = await renderWithProviders(
      createElement(
        RequestLogFiltersSheetView,
        viewProps({
          initialSubview: 'member',
          members: { kind: 'error', failure: 'retryable', isRetrying: true, onRetry },
        })
      )
    );
    const [error] = ui.renderer.root.findAll(type('QueryError'));
    expect(error?.props.variant).toBe('server');
    expect(error?.props.onRetry).toBe(onRetry);
    expect(error?.props.isRetrying).toBe(true);
    expect(ui.renderer.root.findAll(type('SearchField'))).toHaveLength(0);
    ui.unmount();

    const terminal = await renderWithProviders(
      createElement(
        RequestLogFiltersSheetView,
        viewProps({
          initialSubview: 'member',
          members: { kind: 'error', failure: 'permission', isRetrying: false, onRetry },
        })
      )
    );
    const [terminalError] = terminal.renderer.root.findAll(type('QueryError'));
    expect(terminalError?.props.variant).toBe('permission');
    expect(terminalError?.props.onRetry).toBeUndefined();
    terminal.unmount();
  });

  it('lists active members and keeps a missing selected member as fallback', async () => {
    const ui = await renderWithProviders(
      createElement(
        RequestLogFiltersSheetView,
        viewProps({
          initialSubview: 'member',
          filters: { ...EMPTY_ORG_REQUEST_LOG_FILTERS, userId: 'member-missing' },
        })
      )
    );
    const rows = ui.renderer.root.findAll(type('ChoiceRow'));
    const labels = rows.map(row => row.props.label as string);
    expect(labels).toContain('Ada Lovelace');
    expect(labels).toContain('grace@example.com');
    expect(labels).not.toContain('Invited User');
    const fallback = byTestId(ui, 'org-request-logs-filter-member-member-missing');
    expect(fallback.props.label).toBe('member-missing');
    expect(fallback.props.selected).toBe(true);
    expect(ui.renderer.root.findAll(type('SearchField'))).toHaveLength(1);
    ui.unmount();
  });

  it('keeps the other five filters usable while the member lookup loads', async () => {
    const onApply = vi.fn<(filters: OrgRequestLogFilters) => void>();
    const ui = await renderWithProviders(
      createElement(
        RequestLogFiltersSheetView,
        viewProps({
          onApply,
          members: { kind: 'loading' },
        })
      )
    );
    await act(() => {
      callbackOf(
        byTestId(ui, `org-request-logs-filter-auto-${AUTO_MODEL_OPTIONS[0].value}`),
        'onPress'
      )();
    });
    await act(() => {
      callbackOf(byType(ui, 'SheetHeader'), 'onDone')();
    });
    expect(onApply).toHaveBeenCalledWith({
      ...EMPTY_ORG_REQUEST_LOG_FILTERS,
      autoModel: AUTO_MODEL_OPTIONS[0].value,
    });
    ui.unmount();
  });

  it('searches and selects a subtask', async () => {
    const onApply = vi.fn<(filters: OrgRequestLogFilters) => void>();
    const ui = await renderWithProviders(
      createElement(RequestLogFiltersSheetView, viewProps({ initialSubview: 'subtask', onApply }))
    );
    expect(byType(ui, 'SheetHeader').props.title).toBe(
      i18n.t('organization.requestLogs.filters.fields.subtask')
    );
    expect(byType(ui, 'SheetHeader').props.backChevron).toBe(true);
    expect(byType(ui, 'SheetHeader').props.doneHidden).toBe(true);
    await act(() => {
      callbackOf(byType(ui, 'SearchField'), 'onChangeText')('bug');
    });
    const labels = ui.renderer.root
      .findAll(type('ChoiceRow'))
      .map(row => row.props.label as string);
    expect(labels).toContain(i18n.t('organization.requestLogs.filters.subtasks.bug_fixing'));
    expect(labels).not.toContain(
      i18n.t('organization.requestLogs.filters.subtasks.feature_development')
    );
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-subtask-bug_fixing'), 'onPress')();
    });
    expect(byTestId(ui, 'org-request-logs-filter-subtask').props.title).toBe(
      i18n.t('organization.requestLogs.filters.subtasks.bug_fixing')
    );
    await act(() => {
      callbackOf(byType(ui, 'SheetHeader'), 'onDone')();
    });
    expect(onApply).toHaveBeenCalledWith({
      ...EMPTY_ORG_REQUEST_LOG_FILTERS,
      subtask: 'bug_fixing',
    });
    ui.unmount();
  });
});

describe('RequestLogFiltersSheet', () => {
  it('maps the member query loading state into the member view', async () => {
    membersQuery.isPending = true;
    const ui = await renderWithProviders(
      createElement(RequestLogFiltersSheet, {
        visible: true,
        onClose: vi.fn<() => void>(),
        organizationId: 'org-1',
        filters: EMPTY_ORG_REQUEST_LOG_FILTERS,
        onApply: vi.fn<(filters: OrgRequestLogFilters) => void>(),
      })
    );
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-member'), 'onPress')();
    });
    expect(ui.renderer.root.findAll(type('RowSkeleton'))).toHaveLength(5);
    expect(maybeByTestId(ui, 'org-request-logs-filter-member-member-2')).toBeUndefined();
    ui.unmount();
  });

  it('maps a loaded member list into selectable rows', async () => {
    membersQuery.data = { members: MEMBERS };
    const ui = await renderWithProviders(
      createElement(RequestLogFiltersSheet, {
        visible: true,
        onClose: vi.fn<() => void>(),
        organizationId: 'org-1',
        filters: EMPTY_ORG_REQUEST_LOG_FILTERS,
        onApply: vi.fn<(filters: OrgRequestLogFilters) => void>(),
      })
    );
    await act(() => {
      callbackOf(byTestId(ui, 'org-request-logs-filter-member'), 'onPress')();
    });
    expect(byTestId(ui, 'org-request-logs-filter-member-member-2').props.label).toBe(
      'Ada Lovelace'
    );
    ui.unmount();
  });
});
