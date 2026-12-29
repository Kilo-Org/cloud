/* eslint-disable max-lines -- one cohesive mounted suite over one mock harness: the list body states and the list surfaces share every fixture, and a second file would duplicate the mock set that must stay identical for both */
import {
  DEFAULT_SECURITY_FINDING_FILTERS,
  toSecurityFindingParams,
} from '@kilocode/app-shared/security-agent';
import { FlashList } from '@shopify/flash-list';
import { act, type ComponentProps, createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Text } from '@/components/ui/text';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import {
  isLaterInfinitePageError,
  tagInfiniteQueryPageError,
} from '@/lib/query/infinite-retention';
import { renderWithProviders } from '@/test/render-with-providers';
import { AnalysisCapacityNotice } from './analysis-capacity-notice';
import { FindingListScreen } from './finding-list-screen';
import { FindingRowSkeleton } from './finding-row-skeleton';

type FindingFixture = {
  id: string;
  status?: string;
  analysis_status?: string | null;
  analysis?: { triage?: unknown } | null;
  remediationSummary?: {
    status?: string | null;
    prUrl?: string | null;
    latestAttemptId?: string | null;
  } | null;
  remediationCapability?: {
    canStart?: boolean;
    canRetry?: boolean;
    canCancel?: boolean;
    cancelAttemptId?: string | null;
  } | null;
};
type FindingPage = {
  findings: FindingFixture[];
  runningCount?: number;
  concurrencyLimit?: number;
};
type FindingPages = { pages: FindingPage[] };
const findings = vi.hoisted(() => ({
  data: undefined as FindingPages | undefined,
  isLoading: false,
  isError: false,
  /** The failed read's error, which decides the kind of the failure. */
  error: null as unknown,
  isFetching: false,
  // TanStack Query's `fetchStatus`: `paused` is a read the online manager will
  // not run, `fetching` one in flight, `idle` neither.
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  hasNextPage: false,
  dataUpdatedAt: 0,
  refetch: vi.fn(),
  refetchFirstPage: vi.fn(),
  fetchNextPage: vi.fn(),
}));
const repositories = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  /** The repositories read's error, which participates in the one kind. */
  error: null as unknown,
  refetch: vi.fn(),
}));
const capacity = vi.hoisted(() => ({
  state: 'available' as 'loading' | 'error' | 'available' | 'full',
  runningCount: undefined as number | undefined,
  concurrencyLimit: undefined as number | undefined,
  isError: false,
  dataUpdatedAt: 0,
  errorUpdatedAt: 0,
  refetch: vi.fn(),
}));
const analysisStart = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  isPending: false,
}));
const useStartSecurityAnalysis = vi.hoisted(() => vi.fn((_scope: string) => analysisStart));
const remediationStart = vi.hoisted(() => ({ mutateAsync: vi.fn() }));
const remediationRetry = vi.hoisted(() => ({ mutateAsync: vi.fn() }));
const remediationCancel = vi.hoisted(() => ({ mutateAsync: vi.fn() }));
const useStartSecurityRemediation = vi.hoisted(() => vi.fn((_scope: string) => remediationStart));
const useRetrySecurityRemediation = vi.hoisted(() => vi.fn((_scope: string) => remediationRetry));
const useCancelSecurityRemediation = vi.hoisted(() => vi.fn((_scope: string) => remediationCancel));
const confirmDialog = vi.hoisted(() => ({ confirm: vi.fn() }));

/** Records the `(scope, enabled, referenceUpdatedAt)` each mount hands the capacity read. */
const useSecurityAnalysisCapacity = vi.hoisted(() =>
  vi.fn((_scope: string, _enabled?: boolean, _referenceUpdatedAt?: number) => capacity)
);

/** A tRPC client rejection, as `readTrpcErrorField` reads it. */
function trpcError(code: string): Error {
  return Object.assign(new Error(code), { data: { code, message: code } });
}

function analyzableFinding(id: string): FindingFixture {
  return { id, status: 'open', analysis_status: null, remediationSummary: null };
}

function remediableFinding(id: string, overrides: Partial<FindingFixture> = {}): FindingFixture {
  return {
    id,
    status: 'open',
    analysis_status: 'completed',
    remediationSummary: null,
    remediationCapability: {
      canStart: false,
      canRetry: false,
      canCancel: false,
      cancelAttemptId: null,
    },
    ...overrides,
  };
}

// The row the server keeps open after the analysis completed: the one shape
// that fails if `isSecurityFindingAnalyzable` stops checking the analysis
// state, because its status alone would let it through.
function analyzedFinding(id: string): FindingFixture {
  return { id, status: 'open', analysis_status: 'completed', remediationSummary: null };
}

/** The rendered capacity line for `securityAgent.analysis.<key>`, if any. */
function capacityCopy(root: Root, key: 'capacityFull' | 'couldNotCheckCapacity') {
  return root
    .findAllByType(Text)
    .filter(node => node.props.children === `securityAgent.analysis.${key}`);
}
const connectivity = vi.hoisted(() => ({ known: true }));
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  push: vi.fn(),
  setParams: vi.fn(),
  back: vi.fn(),
  dismissTo: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
  useColorScheme: () => 'light',
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));
vi.mock('expo-router', () => ({
  useRouter: () => ({
    push: mocks.push,
    back: mocks.back,
    setParams: mocks.setParams,
    dismissTo: mocks.dismissTo,
  }),
  useFocusEffect: vi.fn(),
  useLocalSearchParams: () => ({ scope: 'personal' }),
}));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return {
    initReactI18next: { type: '3rdParty', init: () => undefined },
    useTranslation: () => ({ t }),
  };
});
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmDialog.confirm, dialog: 'ConfirmDialog' }),
}));
vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/components/ui/icons', () => ({
  ShieldCheck: 'ShieldCheck',
  SlidersHorizontal: 'SlidersHorizontal',
  Info: 'Info',
  X: 'X',
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/picker-sheet', () => ({ PickerSheet: 'PickerSheet' }));
vi.mock('@/components/security-agent/finding-filter-modal', () => ({
  FindingFilterModal: 'FindingFilterModal',
}));
vi.mock('@/components/security-agent/finding-row', () => ({
  FindingRow: 'FindingRow',
  FINDING_ROW_FRAME_CLASS: 'frame',
}));
vi.mock('@/components/tab-screen', () => ({ useTabBarBottomPadding: () => 0 }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-security-agent', () => ({
  useSecurityAgentConfig: () => ({ data: { repositorySelectionMode: 'all' } }),
  useSecurityAgentRepositories: () => repositories,
  useSecurityAnalysisCapacity: (scope: string, enabled?: boolean, referenceUpdatedAt?: number) =>
    useSecurityAnalysisCapacity(scope, enabled, referenceUpdatedAt),
}));
vi.mock('@/lib/hooks/use-security-findings', () => ({
  useSecurityFindings: (...args: unknown[]) => {
    mocks.query(...args);
    return findings;
  },
  useSecurityFindingsFirstPageRefetch: () => findings.refetchFirstPage,
  useStartSecurityAnalysis: (scope: string) => useStartSecurityAnalysis(scope),
}));
vi.mock('@/lib/hooks/use-security-remediation', () => ({
  useStartSecurityRemediation: (scope: string) => useStartSecurityRemediation(scope),
  useRetrySecurityRemediation: (scope: string) => useRetrySecurityRemediation(scope),
  useCancelSecurityRemediation: (scope: string) => useCancelSecurityRemediation(scope),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => (connectivity.known ? 'online' : 'unknown'),
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({ useRouteForegroundRefresh: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/utils', () => ({ cn: (...values: unknown[]) => values.filter(Boolean).join(' ') }));

type Mounted = Awaited<ReturnType<typeof renderWithProviders>>;
type Root = Mounted['renderer']['root'];

let mounted: Mounted | undefined = undefined;
async function mount(routeParams: ComponentProps<typeof FindingListScreen>['routeParams'] = {}) {
  mounted = await renderWithProviders(
    <FindingListScreen scope="personal" routeParams={routeParams} />
  );
  return mounted.renderer.root;
}

async function refresh(control: ReactElement<{ onRefresh: () => void }>) {
  await act(async () => {
    control.props.onRefresh();
    await Promise.resolve();
  });
}

/** Reads the element the list would render for the row at `index`. */
function rowElement(root: Root, index: number): ReactElement<Record<string, unknown>> {
  const list = root.findByType(FlashList);
  const data = list.props.data as FindingFixture[];
  const item = data[index];
  if (!item) {
    throw new Error(`no row at index ${index}`);
  }
  const renderItem = list.props.renderItem as (info: {
    item: FindingFixture;
    index: number;
  }) => ReactElement<Record<string, unknown>>;
  return renderItem({ item, index });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  findings.data = { pages: [{ findings: [], runningCount: 0, concurrencyLimit: 3 }] };
  findings.isLoading = false;
  findings.isError = false;
  findings.error = null;
  findings.isFetching = false;
  findings.fetchStatus = 'idle';
  findings.isFetchingNextPage = false;
  findings.isFetchNextPageError = false;
  findings.hasNextPage = false;
  findings.dataUpdatedAt = 100;
  findings.refetch.mockResolvedValue({ isError: false });
  findings.refetchFirstPage.mockResolvedValue(undefined);
  repositories.isLoading = false;
  repositories.isError = false;
  repositories.error = null;
  repositories.refetch.mockResolvedValue({});
  connectivity.known = true;
  capacity.state = 'available';
  capacity.runningCount = undefined;
  capacity.concurrencyLimit = undefined;
  capacity.isError = false;
  capacity.dataUpdatedAt = 0;
  capacity.errorUpdatedAt = 0;
  capacity.refetch.mockReset();
  analysisStart.mutateAsync.mockReset();
  analysisStart.mutateAsync.mockResolvedValue(undefined);
  remediationStart.mutateAsync.mockReset();
  remediationStart.mutateAsync.mockResolvedValue(undefined);
  remediationRetry.mutateAsync.mockReset();
  remediationRetry.mutateAsync.mockResolvedValue(undefined);
  remediationCancel.mutateAsync.mockReset();
  remediationCancel.mutateAsync.mockResolvedValue(undefined);
  confirmDialog.confirm.mockReset();
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe('Security Agent list surfaces', () => {
  it('centers an empty list outside the list with refresh and the header', async () => {
    const root = await mount();
    const empty = root.findByType(EmptyState);
    expect(empty.props.title).toBe('securityAgent.findingList.emptyTitle');
    expect(empty.props.placement).not.toBe('top');
    expect(root.findAllByType(FlashList)).toHaveLength(0);
    expect(root.findAllByType(ScreenHeader)).toHaveLength(1);
    await refresh(empty.props.refreshControl as ReactElement<{ onRefresh: () => void }>);
    expect(findings.refetch).toHaveBeenCalledOnce();
  });

  it('preserves Clear filters in the centered filtered state', async () => {
    const root = await mount({ severity: 'high' });
    const empty = root.findByType(EmptyState);
    expect(empty.props.title).toBe('securityAgent.findingList.noMatchesTitle');
    const action = empty.props.action as ReactElement<{ onPress: () => void }>;
    act(action.props.onPress);
    // Clearing writes the default filters into this route's params, so the URL
    // and the rendered list cannot disagree.
    expect(mocks.setParams).toHaveBeenCalledWith(
      toSecurityFindingParams(DEFAULT_SECURITY_FINDING_FILTERS)
    );
    const filter = root.findByType(ScreenHeader).props.headerRight as ReactElement<{
      onPress: () => void;
    }>;
    act(filter.props.onPress);
    // The sheet is pushed with the filters the list currently shows.
    expect(mocks.push).toHaveBeenLastCalledWith({
      pathname: '/(app)/security-agent/[scope]/filter',
      params: { scope: 'personal', severity: 'high' },
    });
  });

  it('centers a load failure without cached rows and retains Retry and refresh', async () => {
    findings.isError = true;
    const root = await mount();
    const error = root.findByType(QueryError);
    expect(error.props.placement).not.toBe('top');
    expect(root.findAllByType(EmptyState)).toHaveLength(0);
    act(error.props.onRetry as () => void);
    await refresh(error.props.refreshControl as ReactElement<{ onRefresh: () => void }>);
    expect(findings.refetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the filter available and offers a repositories retry while that fetch failed', async () => {
    repositories.isError = true;
    const root = await mount();
    const filter = root.findByType(ScreenHeader).props.headerRight as ReactElement<{
      onPress: () => void;
      disabled?: boolean;
    }>;
    // The sheet owns its own loading/error state, so the control never becomes
    // a silent no-op: the reader can always open it and retry from inside.
    expect(filter.props.disabled).toBeUndefined();

    const errors = root.findAllByType(QueryError);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.message).toBe('common.couldNotLoadRepositories');
    expect(errors[0]?.props.placement).toBe('top');

    act(filter.props.onPress as () => void);
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: '/(app)/security-agent/[scope]/filter',
      params: { scope: 'personal' },
    });
    act(errors[0]?.props.onRetry as () => void);
    expect(repositories.refetch).toHaveBeenCalledTimes(1);
  });

  it('shows no repositories error once the fetch succeeds', async () => {
    const root = await mount();
    expect(root.findAllByType(QueryError)).toHaveLength(0);
  });

  // D3: the screen reads through two calls, and the failure's KIND decided
  // nothing: a permission refusal and a terminal failure rendered the same
  // "Could not load repositories" + "Could not load findings" pair with two
  // Retrys. One refusal now names itself, once, with no retry.
  it('names a permission refusal once, with no Retry', async () => {
    findings.data = undefined;
    findings.isError = true;
    findings.error = trpcError('FORBIDDEN');
    repositories.isError = true;
    repositories.error = trpcError('FORBIDDEN');
    const root = await mount();

    const errors = root.findAllByType(QueryError);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.variant).toBe('permission');
    expect(errors[0]?.props.onRetry).toBeUndefined();
  });

  it('names a terminal failure once, with no Retry', async () => {
    findings.data = undefined;
    findings.isError = true;
    findings.error = trpcError('NOT_FOUND');
    const root = await mount();

    const errors = root.findAllByType(QueryError);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.variant).toBe('not-found');
    expect(errors[0]?.props.onRetry).toBeUndefined();
  });

  it('keeps the retryable server copy and one Retry for a transient failure', async () => {
    findings.data = undefined;
    findings.isError = true;
    findings.error = trpcError('INTERNAL_SERVER_ERROR');
    repositories.isError = true;
    repositories.error = trpcError('INTERNAL_SERVER_ERROR');
    const root = await mount();

    const errors = root.findAllByType(QueryError);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.variant).toBe('server');
    expect(errors[0]?.props.message).toBe('securityAgent.findingList.couldNotLoad');
    // One Retry recovers BOTH failed reads, because both feed this surface.
    act(errors[0]?.props.onRetry as () => void);
    expect(findings.refetch).toHaveBeenCalledOnce();
    expect(repositories.refetch).toHaveBeenCalledOnce();
  });

  it('refetches only findings and repositories on pull-to-refresh', async () => {
    findings.data = {
      pages: [{ findings: [analyzableFinding('a')], runningCount: 3, concurrencyLimit: 3 }],
    };
    const root = await mount();
    const list = root.findByType(FlashList);

    await refresh(list.props.refreshControl as ReactElement<{ onRefresh: () => void }>);
    expect(findings.refetch).toHaveBeenCalledTimes(1);
    expect(repositories.refetch).toHaveBeenCalledTimes(1);
    expect(findings.refetchFirstPage).not.toHaveBeenCalled();
    expect(capacity.refetch).not.toHaveBeenCalled();
    expect(useSecurityAnalysisCapacity).toHaveBeenLastCalledWith('personal', true, 100);
  });

  it('shows the skeleton for a first read in flight', async () => {
    findings.data = undefined;
    findings.isLoading = true;
    findings.isFetching = true;
    findings.fetchStatus = 'fetching';
    const root = await mount();
    expect(root.findAllByType(FindingRowSkeleton).length).toBeGreaterThan(0);
    expect(root.findAllByType(EmptyState)).toHaveLength(0);
    expect(root.findAllByType(QueryError)).toHaveLength(0);
  });

  it('never claims an empty list when the read is paused, and names the connection', async () => {
    // A resume whose page-one refetch is paused reports `isLoading: false` and
    // `isError: false` with no rows. Claiming "No open findings" there is the
    // defect: the reader gets the offline state with Retry instead.
    findings.data = undefined;
    findings.isLoading = false;
    findings.fetchStatus = 'paused';
    const root = await mount();

    expect(root.findAllByType(EmptyState)).toHaveLength(0);
    expect(root.findAllByType(FindingRowSkeleton)).toHaveLength(0);
    const error = root.findByType(QueryError);
    expect(error.props.variant).toBe('offline');
    // The connection's sentence is the variant's own description; a message
    // here would override it and describe a missing network as a failed read.
    expect(error.props.message).toBeUndefined();
    act(error.props.onRetry as () => void);
    expect(findings.refetch).toHaveBeenCalledOnce();
  });

  it('keeps the skeleton while a paused read has no settled connectivity', async () => {
    connectivity.known = false;
    findings.data = undefined;
    findings.isLoading = false;
    findings.fetchStatus = 'paused';
    const root = await mount();

    expect(root.findAllByType(FindingRowSkeleton).length).toBeGreaterThan(0);
    expect(root.findAllByType(EmptyState)).toHaveLength(0);
    expect(root.findAllByType(QueryError)).toHaveLength(0);
  });

  it('keeps the rows when a resume refetch is paused, and when it fails', async () => {
    findings.data = { pages: [{ findings: [{ id: 'finding-1' }] }] };
    findings.isLoading = false;
    findings.isFetching = false;
    findings.fetchStatus = 'paused';
    const root = await mount();
    expect(root.findByType(FlashList).props.data).toHaveLength(1);
    expect(root.findAllByType(EmptyState)).toHaveLength(0);
    expect(root.findAllByType(QueryError)).toHaveLength(0);

    // The same cache state with a failed page-one refetch: the rows stay, and
    // the failure shows inline rather than replacing the list.
    findings.isError = true;
    const failed = await mount();
    expect(failed.findByType(FlashList).props.data).toHaveLength(1);
    expect(failed.findAllByType(QueryError)).toHaveLength(0);
  });

  it.each([{ items: [] }, { items: [{ id: 'finding-1' }] }])(
    'keeps pagination errors inline with $items',
    async ({ items }) => {
      findings.data = { pages: [{ findings: items }] };
      findings.isError = true;
      findings.isFetchNextPageError = true;
      findings.hasNextPage = true;
      const root = await mount();
      const list = root.findByType(FlashList);
      expect(root.findAllByType(EmptyState)).toHaveLength(0);
      expect(root.findAllByType(QueryError)).toHaveLength(0);
      act(list.props.onEndReached as () => void);
      expect(findings.fetchNextPage).toHaveBeenCalledOnce();
      const footer = list.props.ListFooterComponent as ReactNode;
      mounted?.unmount();
      mounted = await renderWithProviders(createElement('Footer', null, footer));
      const error = mounted.renderer.root.findByType(QueryError);
      expect(error.props.placement).toBe('top');
      act(error.props.onRetry as () => void);
      expect(findings.fetchNextPage).toHaveBeenCalledTimes(2);
    }
  );

  it('draws the page gutter on the list header band', async () => {
    findings.data = { pages: [{ findings: [{ id: 'finding-1' }] }] };
    const root = await mount();
    const list = root.findByType(FlashList);
    // Rows are full-bleed and own their gutters, so the list header draws the
    // page gutter itself and keeps the 12px pad to the first row.
    const header = list.props.ListHeaderComponent as ReactElement<{ className: string }>;
    expect(header.props.className).toBe('px-4 pb-3');
  });

  async function mountHeaderFrom(root: Root) {
    const list = root.findByType(FlashList);
    const header = list.props.ListHeaderComponent as ReactNode;
    mounted?.unmount();
    mounted = await renderWithProviders(createElement('Header', null, header));
    return mounted.renderer.root;
  }

  it('derives analysis capacity from findings pages and enables the probe only while full', async () => {
    findings.data = {
      pages: [
        {
          findings: [analyzableFinding('a'), analyzableFinding('b')],
          runningCount: 3,
          concurrencyLimit: 3,
        },
      ],
    };
    const root = await mount();

    expect(useSecurityAnalysisCapacity).toHaveBeenLastCalledWith('personal', true, 100);
    expect(rowElement(root, 0).props.capacityState).toBe('full');
    expect(rowElement(root, 1).props.capacityState).toBe('full');
    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'capacityFull')).toHaveLength(1);
  });

  it('adopts a freed capacity slot from the probe polled while the page was full', async () => {
    findings.data = {
      pages: [{ findings: [analyzableFinding('a')], runningCount: 3, concurrencyLimit: 3 }],
    };
    capacity.state = 'available';
    capacity.runningCount = 1;
    capacity.concurrencyLimit = 3;
    capacity.dataUpdatedAt = 200;
    const root = await mount();

    expect(useSecurityAnalysisCapacity).toHaveBeenLastCalledWith('personal', true, 100);
    expect(rowElement(root, 0).props.capacityState).toBe('available');
    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'capacityFull')).toHaveLength(0);
  });

  it('does not let a stale probe answer override a newer delivered page', async () => {
    findings.data = {
      pages: [{ findings: [analyzableFinding('a')], runningCount: 3, concurrencyLimit: 3 }],
    };
    findings.dataUpdatedAt = 300;
    capacity.state = 'available';
    capacity.runningCount = 1;
    capacity.concurrencyLimit = 3;
    capacity.dataUpdatedAt = 200;
    const root = await mount();

    expect(useSecurityAnalysisCapacity).toHaveBeenLastCalledWith('personal', true, 300);
    expect(rowElement(root, 0).props.capacityState).toBe('full');
  });

  it('renders a capacity error from a failed findings read and retries page one only', async () => {
    findings.data = {
      pages: [{ findings: [analyzableFinding('a')], runningCount: 0, concurrencyLimit: 3 }],
    };
    findings.isError = true;
    findings.error = trpcError('INTERNAL_SERVER_ERROR');
    const root = await mount();

    expect(rowElement(root, 0).props.capacityState).toBe('error');
    expect(useSecurityAnalysisCapacity).toHaveBeenLastCalledWith('personal', false, 100);
    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'couldNotCheckCapacity')).toHaveLength(1);
    act(header.findByType(AnalysisCapacityNotice).props.onRetry as () => void);
    expect(findings.refetchFirstPage).toHaveBeenCalledOnce();
    expect(findings.refetch).not.toHaveBeenCalled();
  });

  it('retries only the capacity probe when the probe failed', async () => {
    findings.data = {
      pages: [{ findings: [analyzableFinding('a')], runningCount: 3, concurrencyLimit: 3 }],
    };
    capacity.state = 'error';
    capacity.isError = true;
    capacity.errorUpdatedAt = 200;
    const root = await mount();

    expect(rowElement(root, 0).props.capacityState).toBe('error');
    const header = await mountHeaderFrom(root);
    act(header.findByType(AnalysisCapacityNotice).props.onRetry as () => void);
    expect(capacity.refetch).toHaveBeenCalledOnce();
    expect(findings.refetchFirstPage).not.toHaveBeenCalled();
    expect(findings.refetch).not.toHaveBeenCalled();
  });

  it('does not let a pagination error clobber capacity from the delivered page', async () => {
    findings.data = {
      pages: [{ findings: [analyzableFinding('a')], runningCount: 3, concurrencyLimit: 3 }],
    };
    findings.isError = true;
    findings.isFetchNextPageError = true;
    findings.hasNextPage = true;
    const root = await mount();

    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'capacityFull')).toHaveLength(1);
    expect(capacityCopy(header, 'couldNotCheckCapacity')).toHaveLength(0);
  });

  it('does not let a later-page refetch failure clobber capacity from the delivered page', async () => {
    findings.data = {
      pages: [{ findings: [analyzableFinding('a')], runningCount: 3, concurrencyLimit: 3 }],
    };
    const error = tagInfiniteQueryPageError(trpcError('INTERNAL_SERVER_ERROR'), 50);
    expect(isLaterInfinitePageError(error, 0)).toBe(true);
    findings.isError = true;
    findings.error = error;
    const root = await mount();

    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'capacityFull')).toHaveLength(1);
    expect(capacityCopy(header, 'couldNotCheckCapacity')).toHaveLength(0);
  });

  it('reads capacity counters from the latest delivered page', async () => {
    findings.data = {
      pages: [
        { findings: [analyzableFinding('a')], runningCount: 3, concurrencyLimit: 3 },
        { findings: [analyzableFinding('b')], runningCount: 0, concurrencyLimit: 3 },
      ],
    };
    const root = await mount();

    expect(useSecurityAnalysisCapacity).toHaveBeenLastCalledWith('personal', false, 100);
    expect(rowElement(root, 0).props.capacityState).toBe('available');
    expect(rowElement(root, 1).props.capacityState).toBe('available');
    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'capacityFull')).toHaveLength(0);
  });

  it('leaves the capacity notice hidden when no row offers the action', async () => {
    findings.data = {
      pages: [{ findings: [analyzedFinding('a')], runningCount: 3, concurrencyLimit: 3 }],
    };
    const root = await mount();

    expect(root.findByType(FlashList).props.data).toHaveLength(1);
    expect(useSecurityAnalysisCapacity).toHaveBeenLastCalledWith('personal', false, 100);
    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'capacityFull')).toHaveLength(0);
    expect(capacityCopy(header, 'couldNotCheckCapacity')).toHaveLength(0);
  });

  it.each([
    {
      state: 'full with no analyzable row',
      page: { findings: [analyzedFinding('a')], runningCount: 3, concurrencyLimit: 3 },
    },
    {
      state: 'available',
      page: { findings: [analyzableFinding('a')], runningCount: 1, concurrencyLimit: 3 },
    },
    { state: 'loading without counters', page: { findings: [analyzableFinding('a')] } },
  ])('keeps the capacity explanation hidden while $state', async ({ page }) => {
    findings.data = { pages: [page] };
    const root = await mount();
    const header = await mountHeaderFrom(root);
    expect(capacityCopy(header, 'capacityFull')).toHaveLength(0);
    expect(capacityCopy(header, 'couldNotCheckCapacity')).toHaveLength(0);
  });
});

describe('FindingListScreen analysis starts', () => {
  it('mounts the mutation once and isolates pending starts per finding', async () => {
    const findingA = analyzableFinding('a');
    const findingB = analyzableFinding('b');
    findings.data = { pages: [{ findings: [findingA, findingB] }] };
    let resolveA: () => void = () => undefined;
    let resolveB: () => void = () => undefined;
    analysisStart.mutateAsync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveA = resolve;
        })
    );
    analysisStart.mutateAsync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveB = resolve;
        })
    );
    const root = await mount();

    // The screen owns one mutation hook regardless of how many rows exist.
    expect(useStartSecurityAnalysis).toHaveBeenCalledTimes(1);
    expect(useStartSecurityAnalysis).toHaveBeenCalledWith('personal');

    const rowA = rowElement(root, 0);
    const rowB = rowElement(root, 1);
    expect(rowA.props.isStartingAnalysis).toBe(false);
    expect(rowB.props.isStartingAnalysis).toBe(false);
    expect(rowA.props.onStartAnalysis).toBe(rowB.props.onStartAnalysis);
    const firstExtraData = root.findByType(FlashList).props.extraData;
    const start = (row: ReactElement<Record<string, unknown>>, finding: FindingFixture) => {
      (row.props.onStartAnalysis as (finding: FindingFixture) => void)(finding);
    };

    act(() => {
      start(rowA, findingA);
    });
    expect(analysisStart.mutateAsync).toHaveBeenCalledWith({
      findingId: 'a',
      retrySandboxOnly: false,
    });
    expect(rowElement(root, 0).props.isStartingAnalysis).toBe(true);
    expect(rowElement(root, 1).props.isStartingAnalysis).toBe(false);
    expect(root.findByType(FlashList).props.extraData).not.toBe(firstExtraData);

    // A duplicate press on the same pending row is ignored.
    act(() => {
      start(rowElement(root, 0), findingA);
    });
    expect(analysisStart.mutateAsync).toHaveBeenCalledTimes(1);

    // A second row can start while the first is still in flight.
    act(() => {
      start(rowElement(root, 1), findingB);
    });
    expect(analysisStart.mutateAsync).toHaveBeenCalledTimes(2);
    expect(rowElement(root, 1).props.isStartingAnalysis).toBe(true);

    await act(async () => {
      resolveA();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rowElement(root, 0).props.isStartingAnalysis).toBe(false);
    expect(rowElement(root, 1).props.isStartingAnalysis).toBe(true);

    await act(async () => {
      resolveB();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rowElement(root, 1).props.isStartingAnalysis).toBe(false);
  });

  it('releases the pending row when the start rejects', async () => {
    findings.data = { pages: [{ findings: [analyzableFinding('a')] }] };
    analysisStart.mutateAsync.mockRejectedValueOnce(new Error('failed'));
    const root = await mount();

    await act(async () => {
      (rowElement(root, 0).props.onStartAnalysis as (finding: FindingFixture) => void)(
        analyzableFinding('a')
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rowElement(root, 0).props.isStartingAnalysis).toBe(false);
  });

  it('retries with the sandbox-only flag only for triaged failed findings', async () => {
    const failed = {
      ...analyzableFinding('a'),
      analysis_status: 'failed',
      analysis: { triage: { suggestedAction: 'manual_review' } },
    };
    findings.data = { pages: [{ findings: [failed] }] };
    const root = await mount();

    await act(async () => {
      (rowElement(root, 0).props.onStartAnalysis as (finding: FindingFixture) => void)(failed);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(analysisStart.mutateAsync).toHaveBeenCalledWith({
      findingId: 'a',
      retrySandboxOnly: true,
    });
  });

  it('keeps row render props stable across an unrelated refresh', async () => {
    findings.data = { pages: [{ findings: [analyzableFinding('a')] }] };
    const root = await mount();
    const list = root.findByType(FlashList);
    const renderItem = list.props.renderItem;
    const extraData = list.props.extraData;

    await refresh(list.props.refreshControl as ReactElement<{ onRefresh: () => void }>);
    const after = root.findByType(FlashList);
    expect(after.props.renderItem).toBe(renderItem);
    expect(after.props.extraData).toBe(extraData);
  });
});

describe('FindingListScreen remediation actions', () => {
  it('mounts remediation mutations once and isolates pending actions per finding', async () => {
    const findingA = remediableFinding('a', {
      remediationCapability: { canStart: true },
    });
    const findingB = remediableFinding('b', {
      remediationCapability: { canRetry: true },
    });
    findings.data = { pages: [{ findings: [findingA, findingB] }] };
    let resolveA: () => void = () => undefined;
    let resolveB: () => void = () => undefined;
    remediationStart.mutateAsync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveA = resolve;
        })
    );
    remediationRetry.mutateAsync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveB = resolve;
        })
    );
    const root = await mount();

    expect(useStartSecurityRemediation).toHaveBeenCalledTimes(1);
    expect(useStartSecurityRemediation).toHaveBeenCalledWith('personal');
    expect(useRetrySecurityRemediation).toHaveBeenCalledTimes(1);
    expect(useRetrySecurityRemediation).toHaveBeenCalledWith('personal');
    expect(useCancelSecurityRemediation).toHaveBeenCalledTimes(1);
    expect(useCancelSecurityRemediation).toHaveBeenCalledWith('personal');

    const rowA = rowElement(root, 0);
    const rowB = rowElement(root, 1);
    expect(rowA.props.isStartingRemediation).toBe(false);
    expect(rowB.props.isStartingRemediation).toBe(false);
    expect(rowA.props.isCancellingRemediation).toBe(false);
    expect(rowA.props.onStartRemediation).toBe(rowB.props.onStartRemediation);
    const firstExtraData = root.findByType(FlashList).props.extraData;
    const start = (row: ReactElement<Record<string, unknown>>, finding: FindingFixture) => {
      (row.props.onStartRemediation as (finding: FindingFixture) => void)(finding);
    };
    const retry = (row: ReactElement<Record<string, unknown>>, finding: FindingFixture) => {
      (row.props.onRetryRemediation as (finding: FindingFixture) => void)(finding);
    };

    act(() => {
      start(rowA, findingA);
    });
    expect(remediationStart.mutateAsync).toHaveBeenCalledWith({ findingId: 'a' });
    expect(rowElement(root, 0).props.isStartingRemediation).toBe(true);
    expect(rowElement(root, 1).props.isStartingRemediation).toBe(false);
    expect(root.findByType(FlashList).props.extraData).not.toBe(firstExtraData);

    act(() => {
      start(rowElement(root, 0), findingA);
    });
    expect(remediationStart.mutateAsync).toHaveBeenCalledTimes(1);

    act(() => {
      retry(rowElement(root, 1), findingB);
    });
    expect(remediationRetry.mutateAsync).toHaveBeenCalledWith({ findingId: 'b' });
    expect(remediationRetry.mutateAsync).toHaveBeenCalledTimes(1);
    expect(rowElement(root, 1).props.isStartingRemediation).toBe(true);
    expect(rowElement(root, 0).props.isStartingRemediation).toBe(true);

    await act(async () => {
      resolveA();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rowElement(root, 0).props.isStartingRemediation).toBe(false);
    expect(rowElement(root, 1).props.isStartingRemediation).toBe(true);

    await act(async () => {
      resolveB();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rowElement(root, 1).props.isStartingRemediation).toBe(false);
  });

  it('confirms before cancelling and falls back to the summary attempt id', async () => {
    const finding = remediableFinding('a', {
      remediationCapability: { canCancel: true, cancelAttemptId: null },
      remediationSummary: { latestAttemptId: 'attempt-fallback' },
    });
    findings.data = { pages: [{ findings: [finding] }] };
    let resolveCancel: () => void = () => undefined;
    remediationCancel.mutateAsync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveCancel = resolve;
        })
    );
    const root = await mount();
    const row = rowElement(root, 0);

    act(() => {
      (row.props.onCancelRemediation as (finding: FindingFixture) => void)(finding);
    });
    expect(remediationCancel.mutateAsync).not.toHaveBeenCalled();
    expect(confirmDialog.confirm).toHaveBeenCalledTimes(1);
    const request = confirmDialog.confirm.mock.calls[0]?.[0] as {
      title: string;
      message: string;
      confirmLabel: string;
      cancelLabel: string;
      onConfirm: () => void;
    };
    expect(request).toMatchObject({
      title: 'securityAgent.remediation.cancelTitle',
      message: 'securityAgent.remediation.cancelMessage',
      confirmLabel: 'securityAgent.remediation.cancelRemediation',
      cancelLabel: 'common.keepRunning',
    });

    act(() => {
      request.onConfirm();
    });
    expect(remediationCancel.mutateAsync).toHaveBeenCalledWith({
      attemptId: 'attempt-fallback',
      findingId: 'a',
    });
    expect(rowElement(root, 0).props.isCancellingRemediation).toBe(true);

    await act(async () => {
      resolveCancel();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rowElement(root, 0).props.isCancellingRemediation).toBe(false);
  });

  it('releases pending remediation states when actions reject', async () => {
    const findingA = remediableFinding('a', {
      remediationCapability: { canStart: true },
    });
    const findingB = remediableFinding('b', {
      remediationCapability: { canRetry: true },
    });
    const findingC = remediableFinding('c', {
      remediationCapability: { canCancel: true, cancelAttemptId: 'attempt-c' },
    });
    findings.data = { pages: [{ findings: [findingA, findingB, findingC] }] };
    remediationStart.mutateAsync.mockRejectedValueOnce(new Error('failed'));
    remediationRetry.mutateAsync.mockRejectedValueOnce(new Error('failed'));
    remediationCancel.mutateAsync.mockRejectedValueOnce(new Error('failed'));
    const root = await mount();

    await act(async () => {
      (rowElement(root, 0).props.onStartRemediation as (finding: FindingFixture) => void)(findingA);
      (rowElement(root, 1).props.onRetryRemediation as (finding: FindingFixture) => void)(findingB);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rowElement(root, 0).props.isStartingRemediation).toBe(false);
    expect(rowElement(root, 1).props.isStartingRemediation).toBe(false);

    act(() => {
      (rowElement(root, 2).props.onCancelRemediation as (finding: FindingFixture) => void)(
        findingC
      );
    });
    const request = confirmDialog.confirm.mock.calls[0]?.[0] as { onConfirm: () => void };
    await act(async () => {
      request.onConfirm();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(remediationCancel.mutateAsync).toHaveBeenCalledWith({
      attemptId: 'attempt-c',
      findingId: 'c',
    });
    expect(rowElement(root, 2).props.isCancellingRemediation).toBe(false);
  });
});
