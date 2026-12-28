/* eslint-disable max-lines -- polling plus the runtime, snapshot, and sleep-timing presentation cases share one query harness. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactI18next from 'react-i18next';

import { TestRenderer } from '@/test/renderer';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { type SandboxStatusRow } from '@/lib/cloud-environments/sandbox-status-copy';
import { formatDate, formatNumber } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

import { SessionSandboxSection } from './session-sandbox-section';

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }),
  };
});
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn<() => void>(), dialog: null }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn<() => void>(), success: vi.fn<() => void>() },
}));

type CapturedQueryOptions = {
  queryKey: readonly unknown[];
  refetchInterval?: (query: { state: { data?: unknown } }) => number | false;
};

const captured = vi.hoisted(() => ({ queries: [] as CapturedQueryOptions[] }));
const holder = vi.hoisted(() => ({
  statusData: undefined as SandboxStatusRow | undefined,
  statusError: false,
  statusUpdatedAt: 0,
  recoveryData: undefined as unknown,
  recoveryFetching: false,
  recoverySuccess: false,
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: CapturedQueryOptions) => {
    captured.queries.push(options);
    if (options.queryKey[0] === 'getSandboxStatus') {
      return {
        data: holder.statusData,
        isError: holder.statusError,
        isFetching: false,
        isSuccess: holder.statusData !== undefined,
        dataUpdatedAt: holder.statusUpdatedAt,
        refetch: vi.fn<() => void>(),
      };
    }
    return {
      data: holder.recoveryData,
      isError: false,
      isFetching: holder.recoveryFetching,
      isSuccess: holder.recoverySuccess,
      dataUpdatedAt: 0,
      refetch: vi.fn<() => void>(),
    };
  },
  useMutation: () => ({ mutate: vi.fn<() => void>(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn<() => Promise<void>>() }),
}));

vi.mock('@/lib/trpc', () => {
  const queries = {
    getSandboxStatus: {
      queryOptions: (input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['getSandboxStatus', input],
      }),
    },
    getWorkspaceSnapshotRecovery: {
      queryOptions: (input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['getWorkspaceSnapshotRecovery', input],
      }),
      queryKey: () => ['getWorkspaceSnapshotRecovery'],
    },
  };
  return {
    useTRPC: () => ({ cloudAgentNext: queries, organizations: { cloudAgentNext: queries } }),
    trpcClient: {
      cloudAgentNext: { removeWorkspaceSnapshot: { mutate: () => Promise.resolve({}) } },
      organizations: {
        cloudAgentNext: { removeWorkspaceSnapshot: { mutate: () => Promise.resolve({}) } },
      },
    },
  };
});

const NOW = 1_800_000_000_000;
const TIMESTAMP_OPTIONS = { dateStyle: 'medium', timeStyle: 'short' } as const;

function sandboxRow(overrides: Partial<SandboxStatusRow> = {}): SandboxStatusRow {
  return {
    status: 'active',
    provider: 'Cloudflare',
    observedAt: NOW,
    detailCode: 'sandbox_ready',
    runtime: {
      sandboxType: 'isolated-standard',
      kiloCliVersion: '9.9.9',
      wrapperVersion: '8.8.8',
      startedAt: NOW - 600_000,
      stoppedAt: null,
    },
    workspaceSnapshot: { capturedAt: NOW - 120_000 },
    inactivityTimeoutMs: 600_000,
    estimatedSleepAt: NOW + 300_000,
    ...overrides,
  };
}

function formatTimestamp(value: number): string {
  return formatDate(parseTimestamp(value), i18n.language, TIMESTAMP_OPTIONS);
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  captured.queries.length = 0;
  holder.statusData = undefined;
  holder.statusError = false;
  holder.statusUpdatedAt = 0;
  holder.recoveryData = undefined;
  holder.recoveryFetching = false;
  holder.recoverySuccess = false;
  vi.restoreAllMocks();
});

function mountSection(organizationId: string | undefined): TestRenderer.ReactTestRenderer {
  const element = (
    <SessionSandboxSection
      cloudAgentSessionId="workspace_session"
      organizationId={organizationId}
      startFailed={false}
      isReadOnly={false}
    />
  );
  TestRenderer.act(() => {
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('the sandbox section did not mount');
  }
  return renderer;
}

function renderSection(organizationId: string | undefined) {
  mountSection(organizationId);
  const sandboxQuery = captured.queries.find(options => options.queryKey[0] === 'getSandboxStatus');
  if (!sandboxQuery?.refetchInterval) {
    throw new Error('the sandbox read did not register a polling interval');
  }
  return sandboxQuery.refetchInterval;
}

type RowProps = {
  label: string;
  value: string;
  valueFace?: string;
  valueDirection?: string;
};

function rowsOf(rendered: TestRenderer.ReactTestRenderer): RowProps[] {
  return rendered.root.findAllByType('KvRow').map(node => node.props as RowProps);
}

function rowOf(rendered: TestRenderer.ReactTestRenderer, labelKey: string): RowProps | undefined {
  const label = i18n.t(labelKey);
  return rowsOf(rendered).find(row => row.label === label);
}

function textsOf(rendered: TestRenderer.ReactTestRenderer): string[] {
  return rendered.root
    .findAllByType('Text')
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

describe('SessionSandboxSection polling', () => {
  it('polls while the sandbox can still change', () => {
    const interval = renderSection(undefined);

    for (const status of ['active', 'starting', 'stopping', 'unreachable', 'unknown'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(15_000);
    }
  });

  it('stops polling once the status settles', () => {
    const interval = renderSection(undefined);

    for (const status of ['sleeping', 'error'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(false);
    }
  });

  it('polls before the first answer arrives', () => {
    const interval = renderSection(undefined);

    expect(interval({ state: {} })).toBe(15_000);
  });

  it('applies the same rule to the organization-scoped read', () => {
    const interval = renderSection('org-a');

    expect(interval({ state: { data: { status: 'active' } } })).toBe(15_000);
    expect(interval({ state: { data: { status: 'error' } } })).toBe(false);
  });
});

describe('SessionSandboxSection details', () => {
  it('renders runtime, snapshot, and timing rows without debug versions', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    holder.statusData = sandboxRow({
      provider: 'Cloudflare Containers',
      runtime: {
        sandboxType: 'containers-standard-4',
        instanceType: 'c7i.xlarge',
        kiloCliVersion: '9.9.9',
        wrapperVersion: '8.8.8',
        startedAt: NOW - 600_000,
        stoppedAt: null,
      },
      workspaceSnapshot: { capturedAt: NOW - 120_000 },
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: NOW + 300_000,
    });
    holder.statusUpdatedAt = NOW;

    const rendered = mountSection(undefined);
    const texts = textsOf(rendered);
    const rows = rowsOf(rendered);

    expect(texts).toContain(i18n.t('agentChat.environment.sandboxActive'));
    expect(texts).toContain(i18n.t('agentChat.environment.sandboxRuntime'));
    expect(texts).toContain(i18n.t('agentChat.environment.sandboxWorkspaceSnapshot'));
    expect(texts).toContain(i18n.t('agentChat.environment.sandboxTiming'));
    expect(texts).toContain(i18n.t('cloudAgent.compute.sharedWorkspace'));

    expect(rowOf(rendered, 'agentChat.contextUsage.provider')?.value).toBe('Cloudflare Containers');
    expect(rowOf(rendered, 'agentChat.environment.sandboxType')?.value).toBe('Large');

    const instance = rowOf(rendered, 'agentChat.environment.sandboxInstanceType');
    expect(instance).toMatchObject({
      value: 'c7i.xlarge',
      valueFace: 'mono',
      valueDirection: 'ltr',
    });

    const capacity = rowOf(rendered, 'agentChat.environment.sandboxCapacity');
    expect(capacity).toMatchObject({
      value: isolateLtrBidiText('4 vCPU / 8 GiB'),
      valueFace: 'numeric',
      valueDirection: 'ltr',
    });

    expect(rowOf(rendered, 'agentChat.environment.sandboxCaptured')?.value).toBe(
      formatTimestamp(NOW - 120_000)
    );
    expect(rowOf(rendered, 'codeReviewer.reviewDetail.started')?.value).toBe(
      formatTimestamp(NOW - 600_000)
    );
    expect(rowOf(rendered, 'glanceable.failure.other')).toBeUndefined();

    const expectedCountdown = i18n.t('agentChat.environment.sandboxSleepsIn', {
      count: 5,
      displayCount: formatNumber(5, i18n.language),
    });
    expect(rowOf(rendered, 'agentChat.environment.sandboxSleepsInLabel')?.value).toBe(
      expectedCountdown
    );

    const painted = JSON.stringify({ rows, texts });
    expect(painted).not.toContain('9.9.9');
    expect(painted).not.toContain('8.8.8');
  });

  it('hides the countdown during the initial inactivity delay', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    holder.statusData = sandboxRow({
      observedAt: NOW,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: NOW + 600_000,
    });
    holder.statusUpdatedAt = NOW;

    const rendered = mountSection(undefined);
    const texts = textsOf(rendered);

    expect(texts).toContain(i18n.t('agentChat.environment.sandboxActive'));
    expect(rowOf(rendered, 'agentChat.environment.sandboxSleepsInLabel')).toBeUndefined();
    expect(texts).not.toContain(i18n.t('agentChat.environment.sandboxSleepsInLabel'));
  });

  it('shows sleeping soon and the one-minute countdown at the 60-second boundary', () => {
    const deadline = NOW + 600_000;
    vi.spyOn(Date, 'now').mockReturnValue(deadline - 60_000);
    holder.statusData = sandboxRow({
      observedAt: NOW,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: deadline,
    });
    holder.statusUpdatedAt = NOW;

    const rendered = mountSection(undefined);
    const texts = textsOf(rendered);

    expect(texts).toContain(i18n.t('agentChat.environment.sandboxSleepingSoon'));
    expect(texts).toContain(i18n.t('agentChat.environment.sandboxDetailSleepingSoon'));
    const expectedCountdown = i18n.t('agentChat.environment.sandboxSleepsIn', {
      count: 1,
      displayCount: formatNumber(1, i18n.language),
    });
    expect(rowOf(rendered, 'agentChat.environment.sandboxSleepsInLabel')?.value).toBe(
      expectedCountdown
    );
  });

  it('keeps the active label just outside the sleeping-soon threshold', () => {
    const deadline = NOW + 600_000;
    vi.spyOn(Date, 'now').mockReturnValue(deadline - 60_001);
    holder.statusData = sandboxRow({
      observedAt: NOW,
      inactivityTimeoutMs: 600_000,
      estimatedSleepAt: deadline,
    });
    holder.statusUpdatedAt = NOW;

    const texts = textsOf(mountSection(undefined));

    expect(texts).toContain(i18n.t('agentChat.environment.sandboxActive'));
    expect(texts).not.toContain(i18n.t('agentChat.environment.sandboxSleepingSoon'));
  });

  it('omits unknown provider, sandbox type, empty subsections, and debug versions', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    holder.statusData = sandboxRow({
      status: 'unknown',
      detailCode: 'status_unavailable',
      provider: 'Unknown',
      runtime: {
        sandboxType: 'unknown',
        kiloCliVersion: '9.9.9',
        wrapperVersion: '8.8.8',
        startedAt: null,
        stoppedAt: null,
      },
      workspaceSnapshot: undefined,
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    });
    holder.statusUpdatedAt = NOW;

    const rendered = mountSection(undefined);
    const texts = textsOf(rendered);

    expect(rowsOf(rendered)).toEqual([]);
    expect(texts).toContain(i18n.t('agentChat.environment.sandboxStatusUnknown'));
    expect(texts).toContain(i18n.t('agentChat.environment.sandboxDetailUnavailable'));
    expect(texts).not.toContain(i18n.t('agentChat.environment.sandboxRuntime'));
    expect(texts).not.toContain(i18n.t('agentChat.environment.sandboxWorkspaceSnapshot'));
    expect(texts).not.toContain(i18n.t('agentChat.environment.sandboxTiming'));
    expect(texts).not.toContain(i18n.t('agentChat.contextUsage.provider'));
    const painted = JSON.stringify({ rows: rowsOf(rendered), texts });
    expect(painted).not.toContain('9.9.9');
    expect(painted).not.toContain('8.8.8');
  });

  it('uses instance capacity for an AWS sandbox while omitting its unknown sandbox type', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    holder.statusData = sandboxRow({
      status: 'sleeping',
      detailCode: 'sandbox_stopped',
      provider: 'AWS',
      runtime: {
        sandboxType: 'unknown',
        instanceType: 'm7i.xlarge',
        kiloCliVersion: '3.4.5',
        wrapperVersion: '6.7.8',
        startedAt: NOW - 1_800_000,
        stoppedAt: NOW - 60_000,
      },
      workspaceSnapshot: { capturedAt: NOW - 120_000 },
      inactivityTimeoutMs: null,
      estimatedSleepAt: null,
    });
    holder.statusUpdatedAt = NOW;

    const rendered = mountSection(undefined);
    const texts = textsOf(rendered);

    expect(texts).toContain(i18n.t('agentChat.environment.sandboxSleeping'));
    expect(texts).toContain(i18n.t('agentChat.environment.sandboxDetailStopped'));
    expect(rowOf(rendered, 'agentChat.contextUsage.provider')?.value).toBe('AWS');
    expect(rowOf(rendered, 'agentChat.environment.sandboxType')).toBeUndefined();
    expect(rowOf(rendered, 'agentChat.environment.sandboxInstanceType')?.value).toBe('m7i.xlarge');
    expect(rowOf(rendered, 'agentChat.environment.sandboxCapacity')?.value).toBe(
      isolateLtrBidiText('4 vCPU / 16 GiB')
    );
    expect(rowOf(rendered, 'codeReviewer.reviewDetail.started')?.value).toBe(
      formatTimestamp(NOW - 1_800_000)
    );
    expect(rowOf(rendered, 'glanceable.failure.other')?.value).toBe(formatTimestamp(NOW - 60_000));
    expect(rowOf(rendered, 'agentChat.environment.sandboxSleepsInLabel')).toBeUndefined();
  });

  it('renders loading and unavailable states before a snapshot arrives', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    expect(textsOf(mountSection(undefined))).toContain(i18n.t('common.loading'));

    holder.statusError = true;
    expect(textsOf(mountSection(undefined))).toContain(
      i18n.t('agentChat.environment.sandboxDetailUnavailable')
    );
  });
});
