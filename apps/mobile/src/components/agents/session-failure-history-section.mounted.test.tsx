/* eslint-disable max-lines -- One mounted harness covers the four states and the fenced JSON/CSV diagnostics export. */
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { createElement, type ReactElement } from 'react';
import type * as ReactI18next from 'react-i18next';
import { toast } from 'sonner-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { i18n } from '@/i18n';

import { SessionFailureHistorySection } from './session-failure-history-section';

type FailureHistory =
  inferRouterOutputs<MobileRouter>['cloudAgentNextFailures']['getSessionFailureHistory'];

const holder = vi.hoisted(() => ({
  queryState: {
    data: undefined as FailureHistory | undefined,
    isError: false,
    refetch: vi.fn<() => Promise<void>>(),
  },
  lastQueryOptions: undefined as Record<string, unknown> | undefined,
  fetchQuery: vi.fn<(options: { queryKey: [string, { format?: string }] }) => Promise<unknown>>(),
  exportResult: {
    fileName: 'kilo-session-diagnostics-kilo-1.json',
    contentType: 'application/json',
    content: '{"source":"kilo-cloud-session-diagnostics"}',
  },
  auth: { epoch: 0, signOutActive: false },
  share: {
    calls: [] as { uri: string; options?: { mimeType?: string } }[],
    outcome: undefined as 'cancelled' | undefined,
    error: null as Error | null,
  },
  files: {
    writes: [] as { uri: string; content: string }[],
    deletes: [] as string[],
    writeError: null as Error | null,
  },
  registered: [] as string[],
}));

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) =>
        options === undefined ? i18n.t(key) : i18n.t(key, options),
      i18n,
    }),
  };
});
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => {
    holder.lastQueryOptions = options;
    return holder.queryState;
  },
  useQueryClient: () => ({ fetchQuery: holder.fetchQuery }),
}));
vi.mock('@/lib/trpc', () => {
  const procedure = (name: string) => ({
    queryOptions: (input: unknown, config?: Record<string, unknown>) => ({
      queryKey: [name, input],
      ...config,
    }),
    queryKey: (input?: unknown) => [name, input],
  });
  return {
    useTRPC: () => ({
      cloudAgentNextFailures: {
        getSessionFailureHistory: procedure('getSessionFailureHistory'),
        exportSessionDiagnostics: procedure('exportSessionDiagnostics'),
      },
    }),
  };
});
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => holder.auth.epoch,
  isCurrentAuthEpoch: (epoch: number) => epoch === holder.auth.epoch,
}));
vi.mock('@/lib/auth/sign-out-state', () => ({
  isSignOutActive: () => holder.auth.signOutActive,
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn<(message: string) => void>() } }));
vi.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    constructor(_cache: string, name: string) {
      this.uri = `file:///cache/${name}`;
    }
    async write(content: string): Promise<void> {
      holder.files.writes.push({ uri: this.uri, content });
      if (holder.files.writeError !== null) {
        throw holder.files.writeError;
      }
      await Promise.resolve();
    }
    delete(): void {
      holder.files.deletes.push(this.uri);
    }
  }
  return { File: MockFile, Paths: { cache: 'file:///cache' } };
});
vi.mock('@/lib/share-remote-file', () => ({
  getSafeCacheFilename: ({ id, filename }: { id: string; filename: string }) => `${id}-${filename}`,
  shareLocalFile: (uri: string, options?: { mimeType?: string }) => {
    holder.share.calls.push({ uri, options });
    if (holder.share.error !== null) {
      return Promise.reject(holder.share.error);
    }
    return Promise.resolve(holder.share.outcome);
  },
}));
vi.mock('@/lib/temp-file-registry', () => ({
  registerTempFile: (uri: string) => {
    holder.registered.push(uri);
  },
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  AlertTriangle: 'AlertTriangle',
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));

const COMPLETED_RUN: FailureHistory['runs'][number] = {
  messageId: 'msg-completed',
  status: 'completed',
  queuedAt: '2026-12-18T10:00:00.000Z',
  dispatchAcceptedAt: '2026-12-18T10:00:01.000Z',
  agentActivityObservedAt: null,
  terminalAt: '2026-12-18T10:02:00.000Z',
  failureStage: null,
  failureCode: null,
  failureResponsibility: null,
  failureReason: null,
  userVisibleError: null,
  diagnostic: null,
  diagnosticExpiresAt: null,
  diagnosticStatus: 'missing',
  wrapperRunId: null,
};

const EMPTY_HISTORY: FailureHistory = {
  session: {
    cloudAgentSessionId: 'workspace_1',
    kiloSessionId: 'kilo-1',
    createdAt: '2026-12-18T09:50:00.000Z',
    organizationId: null,
    sandboxId: 'sandbox-1',
    title: 'Fixture session',
    gitUrl: null,
  },
  setupFailure: null,
  runs: [COMPLETED_RUN],
  retention: {
    runWindowDays: 90,
    diagnosticDays: 30,
    historyRunLimit: 50,
  },
};

const HAPPY_HISTORY: FailureHistory = {
  ...EMPTY_HISTORY,
  setupFailure: {
    occurredAt: '2026-12-18T09:55:00.000Z',
    stage: 'environment',
    code: 'clone_failed',
    responsibility: 'user',
    reason: 'Repository could not be cloned',
    userVisibleError: 'The repository could not be cloned.',
    diagnostic: 'fatal: repository not found',
    diagnosticExpiresAt: '2027-01-17T09:55:00.000Z',
    diagnosticStatus: 'present',
  },
  runs: [
    {
      ...COMPLETED_RUN,
      messageId: 'msg-failed',
      status: 'failed',
      failureStage: 'agent',
      failureCode: 'provider_error',
      failureResponsibility: 'provider',
      failureReason: 'Upstream provider error',
      userVisibleError: 'The assistant stopped with an error.',
      diagnostic: 'provider response status 502',
      diagnosticExpiresAt: '2027-01-17T10:02:00.000Z',
      diagnosticStatus: 'present',
    },
    ...EMPTY_HISTORY.runs,
  ],
};

type Renderer = TestRenderer.ReactTestRenderer;
type Instance = TestRenderer.ReactTestInstance;

function renderSection(
  state: Partial<typeof holder.queryState> = {},
  props: { cloudAgentSessionId?: string | null; visible?: boolean } = {}
): Renderer {
  holder.queryState = {
    data: 'data' in state ? state.data : HAPPY_HISTORY,
    isError: state.isError ?? false,
    refetch: state.refetch ?? vi.fn<() => Promise<void>>(),
  };
  const ref: { current: Renderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SessionFailureHistorySection, {
        cloudAgentSessionId:
          props.cloudAgentSessionId === undefined ? 'workspace_1' : props.cloudAgentSessionId,
        visible: props.visible ?? true,
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function findByType(root: Instance, type: string): Instance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function findOneByTestID(renderer: Renderer, testID: string): Instance {
  const [found] = renderer.root.findAll(candidate => candidate.props.testID === testID);
  if (!found) {
    throw new Error(`missing ${testID}`);
  }
  return found;
}

function renderedText(instance: Instance): string[] {
  const parts: string[] = [];
  const visit = (node: Instance): void => {
    for (const child of node.children) {
      if (typeof child === 'string') {
        parts.push(child);
      } else if (typeof child !== 'number') {
        visit(child);
      }
    }
  };
  visit(instance);
  return parts;
}

function flushMicrotasks(count: number): Promise<void> {
  if (count === 0) {
    return Promise.resolve();
  }
  return Promise.resolve().then(() => flushMicrotasks(count - 1));
}

async function pressExport(renderer: Renderer, testID: string): Promise<void> {
  const button = findOneByTestID(renderer, testID);
  await act(async () => {
    (button.props.onPress as () => void)();
    await flushMicrotasks(6);
  });
}

let mounted: Renderer | undefined = undefined;

afterEach(() => {
  if (mounted) {
    act(() => {
      mounted?.unmount();
    });
    mounted = undefined;
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  holder.lastQueryOptions = undefined;
  holder.queryState = {
    data: undefined,
    isError: false,
    refetch: vi.fn<() => Promise<void>>(),
  };
  holder.auth.epoch = 0;
  holder.auth.signOutActive = false;
  holder.share.calls = [];
  holder.share.outcome = undefined;
  holder.share.error = null;
  holder.files.writes = [];
  holder.files.deletes = [];
  holder.files.writeError = null;
  holder.registered = [];
  holder.exportResult = {
    fileName: 'kilo-session-diagnostics-kilo-1.json',
    contentType: 'application/json',
    content: '{"source":"kilo-cloud-session-diagnostics"}',
  };
  holder.fetchQuery = vi.fn((options: { queryKey: [string, { format?: string }] }) => {
    const [, input] = options.queryKey;
    if (input.format === 'csv') {
      return Promise.resolve({
        fileName: 'kilo-session-diagnostics-kilo-1.csv',
        contentType: 'text/csv',
        content: 'source,occurred_at\nsetup,2026-12-18T09:55:00.000Z',
      });
    }
    return Promise.resolve(holder.exportResult);
  });
});

describe('SessionFailureHistorySection states', () => {
  it('queries only when visible and the session id is present', () => {
    mounted = renderSection({ data: undefined }, { visible: false });
    expect(holder.lastQueryOptions?.enabled).toBe(false);
    expect(findByType(mounted.root, 'Section')).toHaveLength(0);

    act(() => {
      mounted?.update(
        createElement(SessionFailureHistorySection, {
          cloudAgentSessionId: 'workspace_1',
          visible: true,
        })
      );
    });
    expect(holder.lastQueryOptions?.enabled).toBe(true);
    expect(holder.lastQueryOptions?.queryKey).toEqual([
      'getSessionFailureHistory',
      { cloudAgentSessionId: 'workspace_1' },
    ]);
  });

  it('renders the loading skeleton while the read is unsettled', () => {
    mounted = renderSection({ data: undefined });
    expect(findByType(mounted.root, 'RowGroup')).toHaveLength(2);
    expect(findByType(mounted.root, 'RowSkeleton')).toHaveLength(2);
    expect(findByType(mounted.root, 'Card')).toHaveLength(1);
    expect(findByType(mounted.root, 'Skeleton').length).toBeGreaterThan(2);
    expect(findOneByTestID(mounted, 'session-failure-history-loading')).toBeDefined();
  });

  it('renders the empty state when the session has no failures', () => {
    mounted = renderSection({ data: EMPTY_HISTORY });
    const [empty] = findByType(mounted.root, 'EmptyState');
    expect(empty?.props.title).toBe(i18n.t('sessionFailureHistory.emptyTitle'));
  });

  it('renders the error state and retries the read', () => {
    const refetch = vi.fn<() => Promise<void>>(() => Promise.resolve());
    mounted = renderSection({ data: undefined, isError: true, refetch });
    const [empty] = findByType(mounted.root, 'EmptyState');
    expect(empty?.props.title).toBe(i18n.t('sessionFailureHistory.loadFailedTitle'));
    expect(empty?.props.description).toBe(i18n.t('sessionFailureHistory.loadFailedDescription'));
    const action = empty?.props.action as ReactElement<{
      label: string;
      emphasis: string;
      onPress: () => void;
    }>;
    expect(action.props.label).toBe(i18n.t('common.retry'));
    expect(action.props.emphasis).toBe('quiet');
    act(() => {
      action.props.onPress();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('renders setup failures and failed runs with their timestamps and diagnostics', () => {
    mounted = renderSection({ data: HAPPY_HISTORY });
    const rows = findByType(mounted.root, 'RowFrame');
    expect(rows.map(row => row.props.testID)).toEqual([
      'session-failure-history-setup',
      'session-failure-history-run-msg-failed',
    ]);
    const setupRow = rows.find(row => row.props.testID === 'session-failure-history-setup');
    const failedRow = rows.find(
      row => row.props.testID === 'session-failure-history-run-msg-failed'
    );
    if (!setupRow || !failedRow) {
      throw new Error('missing failure rows');
    }
    expect(setupRow.props.trailing).toBeUndefined();
    expect(setupRow.props.footer).toBeUndefined();
    expect(renderedText(setupRow)).toContain('The repository could not be cloned.');
    expect(renderedText(setupRow)).toContain('fatal: repository not found');
    expect(renderedText(setupRow)).toContain(
      i18n.t('sessionFailureHistory.diagnosticStatus.present')
    );
    expect(renderedText(failedRow)).toContain('The assistant stopped with an error.');
    expect(renderedText(failedRow)).toContain('provider response status 502');
    expect(renderedText(failedRow)).toContain(
      i18n.t('sessionFailureHistory.diagnosticStatus.present')
    );
    expect(
      renderedText(findOneByTestID(mounted, 'session-failure-history-setup-timestamp'))
    ).not.toHaveLength(0);
    expect(
      renderedText(findOneByTestID(mounted, 'session-failure-history-setup-diagnostic-status'))
    ).toEqual([i18n.t('sessionFailureHistory.diagnosticStatus.present')]);
    const kvRows = findByType(mounted.root, 'KvRow');
    expect(kvRows.map(row => row.props.value)).toEqual(['1', '1']);
  });
});

describe('SessionFailureHistorySection diagnostics export', () => {
  it('writes the JSON export to a cache file and shares it with the returned content type', async () => {
    mounted = renderSection({ data: HAPPY_HISTORY });
    await pressExport(mounted, 'session-failure-history-export-json');

    expect(holder.fetchQuery).toHaveBeenCalledTimes(1);
    expect(holder.fetchQuery.mock.calls[0]?.[0].queryKey).toEqual([
      'exportSessionDiagnostics',
      { cloudAgentSessionId: 'workspace_1', format: 'json' },
    ]);
    expect(holder.files.writes).toHaveLength(1);
    expect(holder.files.writes[0]?.content).toBe(holder.exportResult.content);
    expect(holder.share.calls).toEqual([
      {
        uri: holder.files.writes[0]?.uri,
        options: { mimeType: 'application/json' },
      },
    ]);
    expect(holder.registered).toEqual([holder.files.writes[0]?.uri]);
    expect(holder.files.deletes).toEqual([]);
  });

  it('writes the CSV export and shares it with the CSV content type', async () => {
    mounted = renderSection({ data: HAPPY_HISTORY });
    await pressExport(mounted, 'session-failure-history-export-csv');

    expect(holder.fetchQuery.mock.calls[0]?.[0].queryKey).toEqual([
      'exportSessionDiagnostics',
      { cloudAgentSessionId: 'workspace_1', format: 'csv' },
    ]);
    expect(holder.files.writes[0]?.content).toContain('source,occurred_at');
    expect(holder.share.calls[0]?.options).toEqual({ mimeType: 'text/csv' });
  });

  it('removes the temp file and reports an error when sharing fails', async () => {
    holder.share.error = new Error('share failed');
    mounted = renderSection({ data: HAPPY_HISTORY });
    await pressExport(mounted, 'session-failure-history-export-json');

    expect(holder.files.deletes).toEqual([holder.files.writes[0]?.uri]);
    expect(toast.error).toHaveBeenCalledWith(i18n.t('sessionFailureHistory.exportFailed'));
  });

  it('removes the temp file when sharing is cancelled', async () => {
    holder.share.outcome = 'cancelled';
    mounted = renderSection({ data: HAPPY_HISTORY });
    await pressExport(mounted, 'session-failure-history-export-json');

    expect(holder.files.deletes).toEqual([holder.files.writes[0]?.uri]);
    expect(holder.registered).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does not share when the auth epoch changes while the export is in flight', async () => {
    holder.fetchQuery = vi.fn(() => {
      holder.auth.epoch = 1;
      return Promise.resolve(holder.exportResult);
    });
    mounted = renderSection({ data: HAPPY_HISTORY });
    await pressExport(mounted, 'session-failure-history-export-json');

    expect(holder.files.writes).toEqual([]);
    expect(holder.share.calls).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
