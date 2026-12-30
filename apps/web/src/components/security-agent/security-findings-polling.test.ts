import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseHTML } from 'linkedom';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SecurityFindingWithRemediation } from '@/lib/security-agent/db/security-remediation';
import type {
  FindingStatusInvalidation,
  FindingStatusSnapshot,
  patchFindingsWithStatusDeltas as PatchFindingsWithStatusDeltasFunction,
  useScopedFindingStatusPolling as UseScopedFindingStatusPolling,
} from './security-findings-polling';

Object.assign(globalThis, { React });

type MockQueryState = {
  data: FindingStatusSnapshot[] | undefined;
  dataUpdatedAt: number;
  isFetching: boolean;
  isError: boolean;
  errorUpdatedAt: number;
};

const mockRefetch = jest.fn(async () => undefined);
let mockQueryState: MockQueryState = {
  data: undefined,
  dataUpdatedAt: 0,
  isFetching: false,
  isError: false,
  errorUpdatedAt: 0,
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ ...mockQueryState, refetch: mockRefetch }),
}));

let useScopedFindingStatusPolling: typeof UseScopedFindingStatusPolling;
let patchFindingsWithStatusDeltas: typeof PatchFindingsWithStatusDeltasFunction;

beforeAll(async () => {
  ({ patchFindingsWithStatusDeltas, useScopedFindingStatusPolling } =
    await import('./security-findings-polling'));
});

const FINDING_ID = '00000000-0000-4000-8000-000000000001';
const SECOND_FINDING_ID = '00000000-0000-4000-8000-000000000002';

const STATUS_QUERY_OPTIONS = {
  queryKey: ['security-finding-statuses', 'test'],
  queryFn: async (): Promise<FindingStatusSnapshot[]> => [],
};

function makeFinding(
  overrides: Partial<SecurityFindingWithRemediation> = {}
): SecurityFindingWithRemediation {
  return {
    id: FINDING_ID,
    status: 'open',
    analysis_status: 'running',
    remediationSummary: null,
    ...overrides,
  } as SecurityFindingWithRemediation;
}

function makeSnapshot(overrides: Partial<FindingStatusSnapshot> = {}): FindingStatusSnapshot {
  return {
    id: FINDING_ID,
    status: 'open',
    analysisStatus: 'running',
    remediationStatus: null,
    ...overrides,
  };
}

type HarnessProps = {
  activeIds: readonly string[];
  findings: readonly SecurityFindingWithRemediation[];
  enabled: boolean;
  keepPollingWhileEnabled?: boolean;
  onInvalidate: (invalidation: FindingStatusInvalidation) => void;
};

function Harness({
  activeIds,
  findings,
  enabled,
  keepPollingWhileEnabled,
  onInvalidate,
}: HarnessProps) {
  useScopedFindingStatusPolling({
    activeIds,
    findings,
    enabled,
    queryOptions: STATUS_QUERY_OPTIONS,
    keepPollingWhileEnabled,
    onInvalidate,
  });
  return null;
}

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed: Record<string, unknown> = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.entries(installed).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
    return [name, descriptor] as const;
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

describe('useScopedFindingStatusPolling effects', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let invalidations: FindingStatusInvalidation[];

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    mockRefetch.mockClear();
    mockQueryState = {
      data: undefined,
      dataUpdatedAt: 0,
      isFetching: false,
      isError: false,
      errorUpdatedAt: 0,
    };
    invalidations = [];
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
    jest.useRealTimers();
  });

  function render(props: Omit<HarnessProps, 'onInvalidate'>) {
    act(() => {
      root.render(
        createElement(Harness, {
          ...props,
          onInvalidate: invalidation => invalidations.push(invalidation),
        })
      );
    });
  }

  function advance(ms: number) {
    act(() => {
      jest.advanceTimersByTime(ms);
    });
  }

  function setQueryData(data: FindingStatusSnapshot[], dataUpdatedAt: number) {
    mockQueryState = {
      data,
      dataUpdatedAt,
      isFetching: false,
      isError: false,
      errorUpdatedAt: 0,
    };
  }

  it('polls with backoff and resets to the initial delay after a transition', () => {
    const findings = [makeFinding()];
    const renderStatus = () => render({ activeIds: [FINDING_ID], findings, enabled: true });

    renderStatus();
    expect(mockRefetch).not.toHaveBeenCalled();

    setQueryData([makeSnapshot()], 1);
    renderStatus();
    expect(invalidations).toEqual([]);
    expect(mockRefetch).not.toHaveBeenCalled();

    advance(4999);
    expect(mockRefetch).not.toHaveBeenCalled();
    advance(1);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    setQueryData([makeSnapshot()], 2);
    renderStatus();
    advance(9999);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    advance(1);
    expect(mockRefetch).toHaveBeenCalledTimes(2);

    // Still-active transition resets the schedule to 5s rather than leaving it unset.
    setQueryData([makeSnapshot({ analysisStatus: 'pending' })], 3);
    renderStatus();
    expect(invalidations).toEqual([{ listFindings: true, stats: false }]);
    advance(5000);
    expect(mockRefetch).toHaveBeenCalledTimes(3);

    // The first unchanged response after a transition doubles to 10s, not another 5s.
    setQueryData([makeSnapshot({ analysisStatus: 'pending' })], 4);
    renderStatus();
    advance(5000);
    expect(mockRefetch).toHaveBeenCalledTimes(3);
    advance(5000);
    expect(mockRefetch).toHaveBeenCalledTimes(4);
  });

  it('refetches immediately when a re-activated finding has stale cached status data', () => {
    const findings = [makeFinding()];
    const renderStatus = (enabled: boolean) =>
      render({ activeIds: enabled ? [FINDING_ID] : [], findings, enabled });

    renderStatus(true);
    setQueryData([makeSnapshot()], 1);
    renderStatus(true);
    advance(5000);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    setQueryData([makeSnapshot({ analysisStatus: 'completed' })], 2);
    renderStatus(true);
    expect(invalidations).toEqual([{ listFindings: true, stats: false }]);
    advance(30000);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    // Hide the finding while the query cache keeps its terminal response.
    renderStatus(false);
    invalidations = [];
    mockRefetch.mockClear();

    // Re-activate within the cache's stale window: the cached terminal response
    // must be refetched immediately and ignored until the fresh response arrives.
    setQueryData([makeSnapshot({ analysisStatus: 'completed' })], 2);
    renderStatus(true);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(invalidations).toEqual([]);

    setQueryData([makeSnapshot()], 3);
    renderStatus(true);
    expect(invalidations).toEqual([]);
    advance(5000);
    expect(mockRefetch).toHaveBeenCalledTimes(2);
  });

  it('keeps polling while one requested finding is active and stops once all are terminal', () => {
    const findings = [makeFinding(), makeFinding({ id: SECOND_FINDING_ID })];
    const activeIds = [FINDING_ID, SECOND_FINDING_ID];
    const renderStatus = () => render({ activeIds, findings, enabled: true });

    renderStatus();
    setQueryData(
      [makeSnapshot(), makeSnapshot({ id: SECOND_FINDING_ID, analysisStatus: 'completed' })],
      1
    );
    renderStatus();
    expect(invalidations).toEqual([{ listFindings: true, stats: false }]);
    advance(5000);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    setQueryData(
      [
        makeSnapshot({ analysisStatus: 'completed' }),
        makeSnapshot({ id: SECOND_FINDING_ID, analysisStatus: 'completed' }),
      ],
      2
    );
    renderStatus();
    expect(invalidations).toHaveLength(2);
    advance(30000);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('keeps polling terminal snapshots while keeping polling and stops when disabled', () => {
    const findings = [makeFinding({ analysis_status: 'completed' })];
    const renderStatus = (enabled: boolean) =>
      render({
        activeIds: enabled ? [FINDING_ID] : [],
        findings,
        enabled,
        keepPollingWhileEnabled: true,
      });

    renderStatus(true);
    setQueryData([makeSnapshot({ analysisStatus: 'completed' })], 1);
    renderStatus(true);
    expect(invalidations).toEqual([]);

    advance(5000);
    expect(mockRefetch).toHaveBeenCalledTimes(1);

    setQueryData([makeSnapshot({ analysisStatus: 'completed' })], 2);
    renderStatus(true);
    advance(9999);
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    advance(1);
    expect(mockRefetch).toHaveBeenCalledTimes(2);

    render({
      activeIds: [FINDING_ID],
      findings,
      enabled: false,
      keepPollingWhileEnabled: true,
    });
    advance(120000);
    expect(mockRefetch).toHaveBeenCalledTimes(2);
  });
});

describe('patchFindingsWithStatusDeltas', () => {
  it('returns the original array when no cached row changes', () => {
    const findings = [makeFinding({ remediationSummary: null })];
    const unchanged = patchFindingsWithStatusDeltas(findings, [
      makeSnapshot({ analysisStatus: 'running', remediationStatus: null }),
    ]);
    expect(unchanged.findings).toBe(findings);
    expect(unchanged.needsRefetch).toBe(false);

    const missingRow = patchFindingsWithStatusDeltas(findings, [
      makeSnapshot({ id: SECOND_FINDING_ID, analysisStatus: 'completed' }),
    ]);
    expect(missingRow.findings).toBe(findings);
    expect(missingRow.needsRefetch).toBe(false);
  });

  it('patches analysis and remediation status deltas into new row objects', () => {
    const remediationSummary = {
      status: 'queued',
      latestAttempt: null,
    } as unknown as SecurityFindingWithRemediation['remediationSummary'];
    const findings = [makeFinding({ analysis_status: 'running', remediationSummary })];
    const patched = patchFindingsWithStatusDeltas(findings, [
      makeSnapshot({ analysisStatus: 'completed', remediationStatus: 'queued' }),
    ]);
    expect(patched.needsRefetch).toBe(false);
    expect(patched.findings).not.toBe(findings);
    expect(patched.findings[0]).not.toBe(findings[0]);
    expect(patched.findings[0].analysis_status).toBe('completed');

    const withAttempt = [
      makeFinding({
        remediationSummary: {
          status: 'failed',
          latestAttempt: { status: 'failed' },
        } as unknown as SecurityFindingWithRemediation['remediationSummary'],
      }),
    ];
    const attemptPatched = patchFindingsWithStatusDeltas(withAttempt, [
      makeSnapshot({ analysisStatus: 'running', remediationStatus: 'running' }),
    ]);
    expect(attemptPatched.needsRefetch).toBe(false);
    expect(attemptPatched.findings[0].remediationSummary?.latestAttempt?.status).toBe('running');
  });

  it('flags refetch when a remediation status cannot be patched without a cached summary', () => {
    const findings = [makeFinding({ analysis_status: 'running', remediationSummary: null })];
    const patched = patchFindingsWithStatusDeltas(findings, [
      makeSnapshot({ analysisStatus: 'running', remediationStatus: 'queued' }),
    ]);
    expect(patched.findings).toBe(findings);
    expect(patched.needsRefetch).toBe(true);
  });
});
