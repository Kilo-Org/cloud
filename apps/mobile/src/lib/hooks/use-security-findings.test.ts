// P1-A-08e wiring tests for `useDismissSecurityFinding`.
//
// The dismiss screen owns the inline error copy; these tests assert the HOOK
// WIRING: the `mutationFn` delegates to the matching
// `trpcClient.(organizations.)securityAgent.dismissFinding.mutate`, the
// hoisted operation key is merged into the input, and the key rotation policy
// (real `isSecuritySyncRetryable` — the dismiss and sync procedures share the
// same security ledger) runs inside `mutationFn`. Only
// `useHoistedOperationKey` is mocked (it holds React ref state that needs a
// mounted renderer).
/* eslint-disable max-lines -- one harness for the hooks module: dismissal wiring/rotation, analysis toasts and the findings query options */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as OperationKeyModule from '@/lib/operation-key';
import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import type * as ReactModule from 'react';
import type * as ReactI18nextModule from 'react-i18next';
import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import type * as SecurityAgentCommandsModule from './use-security-agent-commands';
import { INFINITE_QUERY_MAX_PAGES, isLaterInfinitePageError } from '@/lib/query/infinite-retention';
import { i18n } from '@/i18n';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import { SECURITY_SERVICE_UNAVAILABLE_MESSAGE } from '@/lib/security-agent-ledger';
import {
  buildSecurityFindingsQueryKey,
  buildSecurityFindingsQueryOptions,
  dismissFindingIntentFingerprint,
  type ListFindingsFilters,
  useDismissSecurityFinding,
  useSecurityAnalysis,
  useStartSecurityAnalysis,
} from './use-security-findings';

const hoistedKeys = vi.hoisted(() => ({
  getKey: vi.fn(() => 'hoisted-op-key'),
  rotateKey: vi.fn(),
}));

const trackCommandMock = vi.hoisted(() => vi.fn());
const invalidateQueriesMock = vi.hoisted(() => vi.fn());
const useQueryMock = vi.hoisted(() => vi.fn());
const toastErrorMock = vi.fn();

// Real effects need a rendering context; run them synchronously so the status
// change effect can be observed when the hook is called as a plain function.
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useEffect: vi.fn((effect: () => unknown) => {
      effect();
    }),
  };
});

vi.mock('expo-crypto', () => ({
  randomUUID: () => 'not-used',
}));

// The dismissal and analysis hooks read the reader's role through the
// organization query chain, which reaches expo-router and the Expo runtime this
// pure project has no build for. The boundary is stubbed and the real
// `isMoneyRole` rule is applied to whatever role a case sets.
const trialRole = vi.hoisted(() => ({ role: undefined as string | undefined }));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/hooks/use-organization-queries', async () => {
  const { canManageOrganizationBilling } = await vi.importActual<typeof OrganizationsModule>(
    '@kilocode/app-shared/organizations'
  );
  return {
    isMoneyRole: canManageOrganizationBilling,
    useOrgBoundary: () => ({ role: trialRole.role }),
  };
});
// The billing step's label is catalog copy read through `useTranslation`, and
// this pure suite mounts no renderer for it: the double returns the key.
vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof ReactI18nextModule>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/query/schedule-cache-maintenance', () => ({ scheduleCacheMaintenance: vi.fn() }));

vi.mock('@/lib/operation-key', async importOriginal => {
  const actual = await importOriginal<typeof OperationKeyModule>();
  return { ...actual, useHoistedOperationKey: () => hoistedKeys };
});

vi.mock('@kilocode/app-shared/security-agent', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentModule>();
  return {
    ...actual,
    isPersonalSecurityScope: (scope: string) => scope === 'personal',
    getRemediationUnavailableCopy: () => undefined,
  };
});

vi.mock('@/lib/hooks/use-security-agent-commands', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentCommandsModule>();
  return { ...actual, trackSecurityAgentCommand: trackCommandMock };
});

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: {
    // The real adapter forwards options only when the caller passed one, so a
    // bare-copy call and a toast carrying a step stay distinguishable.
    error: (msg: string, options?: unknown) =>
      options === undefined ? toastErrorMock(msg) : toastErrorMock(msg, options),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('sonner-native', () => ({
  toast: { error: (msg: string) => toastErrorMock(msg) },
}));

// `use-security-agent-mutations` imports the outbox (P1-E-40c), which pulls in
// `@sentry/react-native` (Flow) transitively; mock it so this pure-logic test
// never loads react-native's index.js.
vi.mock('@/lib/persist/use-mutation-outbox', () => ({
  useMutationOutbox: () => ({
    getStoredOperationKey: vi.fn(() => null),
    writeSafeRetry: vi.fn(async (row: { operationKey: string }) => {
      await Promise.resolve();
      return row.operationKey;
    }),
    writeReconcileFirst: vi.fn(async (row: { operationKey: string }) => {
      await Promise.resolve();
      return row.operationKey;
    }),
    remove: vi.fn(async () => {
      await Promise.resolve();
    }),
    needsReconcile: [],
    loaded: true,
    whenLoaded: vi.fn(async () => {
      await Promise.resolve();
      return true;
    }),
    refresh: vi.fn(),
  }),
}));

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onError?: (error: unknown) => void;
  onSuccess?: (result: unknown, vars: unknown) => void;
  onSettled?: (data?: unknown, error?: unknown, vars?: unknown) => Promise<void> | void;
  onMutate?: (vars: unknown) => unknown;
};

let lastCapturedOptions: MutationOptions | null = null;
const personalDismissMutateMock = vi.fn();
const orgDismissMutateMock = vi.fn();
const personalStartAnalysisMutateMock = vi.fn();
const orgStartAnalysisMutateMock = vi.fn();
const personalListFindingsQueryMock = vi.fn();
const orgListFindingsQueryMock = vi.fn();

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false, error: null };
  },
  useQueryClient: () => ({
    invalidateQueries: invalidateQueriesMock,
    setQueryData: vi.fn(),
    getQueryData: vi.fn(),
    cancelQueries: vi.fn(),
  }),
  useInfiniteQuery: vi.fn(),
  useQuery: useQueryMock,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    securityAgent: {
      getFinding: { queryKey: () => ['securityAgent', 'getFinding'] },
      getAnalysis: {
        queryKey: () => ['securityAgent', 'getAnalysis'],
        queryOptions: (input: unknown) => ({
          queryKey: ['securityAgent', 'getAnalysis', input],
        }),
      },
      getAnalysisCapacity: { queryKey: () => ['securityAgent', 'getAnalysisCapacity'] },
      getFindingStatuses: {
        queryKey: () => ['securityAgent', 'getFindingStatuses'],
        queryOptions: (input: unknown) => ({
          queryKey: ['securityAgent', 'getFindingStatuses', input],
        }),
      },
      listFindings: { queryKey: () => ['securityAgent', 'listFindings'] },
      getDashboardStats: { queryKey: () => ['securityAgent', 'getDashboardStats'] },
    },
    organizations: {
      securityAgent: {
        getFinding: { queryKey: () => ['securityAgent', 'getFinding'] },
        getAnalysis: {
          queryKey: () => ['securityAgent', 'getAnalysis'],
          queryOptions: (input: unknown) => ({
            queryKey: ['organizations', 'securityAgent', 'getAnalysis', input],
          }),
        },
        getAnalysisCapacity: {
          queryKey: () => ['organizations', 'securityAgent', 'getAnalysisCapacity'],
        },
        getFindingStatuses: {
          queryKey: () => ['securityAgent', 'getFindingStatuses'],
          queryOptions: (input: unknown) => ({
            queryKey: ['organizations', 'securityAgent', 'getFindingStatuses', input],
          }),
        },
        listFindings: { queryKey: () => ['securityAgent', 'listFindings'] },
        getDashboardStats: { queryKey: () => ['securityAgent', 'getDashboardStats'] },
      },
    },
  }),
  trpcClient: {
    securityAgent: {
      dismissFinding: { mutate: (vars: unknown) => personalDismissMutateMock(vars) },
      startAnalysis: { mutate: (vars: unknown) => personalStartAnalysisMutateMock(vars) },
      listFindings: { query: (vars: unknown) => personalListFindingsQueryMock(vars) },
    },
    organizations: {
      securityAgent: {
        dismissFinding: { mutate: (vars: unknown) => orgDismissMutateMock(vars) },
        startAnalysis: { mutate: (vars: unknown) => orgStartAnalysisMutateMock(vars) },
        listFindings: { query: (vars: unknown) => orgListFindingsQueryMock(vars) },
      },
    },
  },
}));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FINDING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// The catalog sentences for a lapsed organization plan, resolved through i18n
// so a reworded catalog follows instead of drifting from a fixture: the one
// that names the person who can fix it, and the one that offers the step
// instead.
const TRIAL_ENDED_COPY = i18n.t('common.organizationTrialEnded');
const TRIAL_ENDED_BILLING_COPY = i18n.t('common.organizationTrialEndedBilling');
// The step's label, read as the catalog key this suite's translation double
// returns for it.
const BILLING_ACTION_LABEL = 'organization.hub.manageBilling';

const DISMISS_VARS = {
  findingId: FINDING_ID,
  reason: 'not_used',
  comment: 'retired code',
} as const;

describe('useDismissSecurityFinding (P1-A-08e wiring)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    personalDismissMutateMock.mockReset();
    orgDismissMutateMock.mockReset();
    toastErrorMock.mockReset();
    trackCommandMock.mockClear();
    hoistedKeys.getKey.mockClear();
    hoistedKeys.rotateKey.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('delegates a personal dismissal to securityAgent.dismissFinding.mutate with the hoisted key', async () => {
    const result = { success: true, accepted: true, commandId: 'cmd-1' };
    personalDismissMutateMock.mockResolvedValueOnce(result);
    useDismissSecurityFinding('personal');

    await expect(lastCapturedOptions?.mutationFn?.(DISMISS_VARS)).resolves.toEqual(result);

    expect(hoistedKeys.getKey).toHaveBeenCalled();
    expect(personalDismissMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        findingId: FINDING_ID,
        reason: 'not_used',
        comment: 'retired code',
        operationKey: 'hoisted-op-key',
      })
    );
  });

  it('delegates an org dismissal to organizations.securityAgent.dismissFinding.mutate with the key', async () => {
    orgDismissMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-2' });
    useDismissSecurityFinding(ORG_ID);

    await lastCapturedOptions?.mutationFn?.(DISMISS_VARS);

    expect(orgDismissMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        findingId: FINDING_ID,
        operationKey: 'hoisted-op-key',
      })
    );
  });

  it('regenerates the key after a successful dismissal (fresh intent next)', async () => {
    personalDismissMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-1' });
    useDismissSecurityFinding('personal');

    await lastCapturedOptions?.mutationFn?.(DISMISS_VARS);

    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the key on an in-progress CONFLICT and maps it onto retryable copy', async () => {
    personalDismissMutateMock.mockRejectedValueOnce(new Error('operation_in_progress'));
    useDismissSecurityFinding('personal');

    await expect(lastCapturedOptions?.mutationFn?.(DISMISS_VARS)).rejects.toMatchObject({
      message: 'This dismissal is already in progress. Please try again.',
    });
    expect(hoistedKeys.rotateKey).not.toHaveBeenCalled();
  });

  // The rest of the retryability matrix belongs to `isSecuritySyncRetryable`
  // (tested in use-security-agent-mutations.test.ts); the hook only needs one
  // retryable and one terminal case.
  it('regenerates the key on a non-retryable failure and shows the generic copy', async () => {
    const badRequest = new Error('Invalid dismissal reason');
    Object.assign(badRequest, { data: { code: 'BAD_REQUEST' } });
    personalDismissMutateMock.mockRejectedValueOnce(badRequest);
    useDismissSecurityFinding('personal');

    // The server's English reason is not a catalog string, so the surface reads
    // the localized terminal-fallback sentence while the raw rejection stays as
    // `cause`.
    await expect(lastCapturedOptions?.mutationFn?.(DISMISS_VARS)).rejects.toMatchObject({
      message: 'Could not complete this action. The problem needs fixing before you can retry.',
    });
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('onSuccess tracks the accepted command', () => {
    useDismissSecurityFinding('personal');
    lastCapturedOptions?.onSuccess?.({ success: true, commandId: 'cmd-9' }, DISMISS_VARS);
    expect(trackCommandMock).toHaveBeenCalled();
  });

  it('regenerates the key when the Worker was unreachable and shows retry copy', async () => {
    personalDismissMutateMock.mockRejectedValueOnce(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    useDismissSecurityFinding('personal');

    // The server settled the intent's row, so the next submit needs a new key...
    await expect(lastCapturedOptions?.mutationFn?.(DISMISS_VARS)).rejects.toMatchObject({
      message: 'The security service is unavailable. Try again.',
    });
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });
});

describe('useStartSecurityAnalysis (P1-B-18 forceSandbox)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    personalStartAnalysisMutateMock.mockReset();
    orgStartAnalysisMutateMock.mockReset();
    trackCommandMock.mockClear();
    invalidateQueriesMock.mockClear();
    toastErrorMock.mockReset();
    trialRole.role = undefined;
  });

  it('always sends forceSandbox: true on a personal analysis start', async () => {
    personalStartAnalysisMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-1' });
    useStartSecurityAnalysis('personal');

    await lastCapturedOptions?.mutationFn?.({ findingId: FINDING_ID });

    expect(personalStartAnalysisMutateMock).toHaveBeenCalledWith({
      findingId: FINDING_ID,
      forceSandbox: true,
    });
  });

  it('always sends forceSandbox: true on an org analysis start', async () => {
    orgStartAnalysisMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-2' });
    useStartSecurityAnalysis(ORG_ID);

    await lastCapturedOptions?.mutationFn?.({ findingId: FINDING_ID, retrySandboxOnly: true });

    expect(orgStartAnalysisMutateMock).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      findingId: FINDING_ID,
      retrySandboxOnly: true,
      forceSandbox: true,
    });
  });

  it('onSuccess with no commandId skips command tracking but still invalidates queries', () => {
    useStartSecurityAnalysis('personal');

    // The invalidation calls run synchronously while the Promise.all array is
    // built, so no await is needed to observe them.
    lastCapturedOptions?.onSuccess?.({ commandId: undefined }, { findingId: FINDING_ID });

    expect(trackCommandMock).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).toHaveBeenCalled();
  });

  it('toasts the catalog copy for a known server marker and the server text otherwise', () => {
    useStartSecurityAnalysis('personal');

    lastCapturedOptions?.onError?.(new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE));
    expect(toastErrorMock).toHaveBeenCalledWith('The security service is unavailable. Try again.');

    toastErrorMock.mockClear();
    lastCapturedOptions?.onError?.(new Error('Analysis queue is full'));
    expect(toastErrorMock).toHaveBeenCalledWith('Analysis queue is full');
  });

  it('offers the plan step with the billing copy to a role that can change the plan', () => {
    trialRole.role = 'owner';
    useStartSecurityAnalysis(ORG_ID);

    lastCapturedOptions?.onError?.(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE));

    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_BILLING_COPY, {
      action: { label: BILLING_ACTION_LABEL, onClick: expect.any(Function) },
    });
  });

  it('names the owner and offers no step to a reader who cannot change the plan', () => {
    trialRole.role = 'member';
    useStartSecurityAnalysis(ORG_ID);

    lastCapturedOptions?.onError?.(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE));

    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_COPY);
  });

  it('keeps an unrelated failure its own copy and offers no step', () => {
    trialRole.role = 'owner';
    useStartSecurityAnalysis(ORG_ID);

    lastCapturedOptions?.onError?.(new Error('Analysis queue is full'));

    // A single-argument toast: no step beside a failure that is not the
    // trial refusal, even for a role that could take one.
    expect(toastErrorMock).toHaveBeenCalledWith('Analysis queue is full');
  });
});

describe('dismissFindingIntentFingerprint (P1-A-08e changed-input)', () => {
  it('stays stable for a retry of the same scope+finding and rotates when any intent input changes', () => {
    const original = dismissFindingIntentFingerprint('personal', DISMISS_VARS);
    expect(dismissFindingIntentFingerprint('personal', DISMISS_VARS)).toBe(original);

    expect(
      dismissFindingIntentFingerprint('personal', { ...DISMISS_VARS, findingId: FINDING_ID })
    ).toBe(original);
    expect(
      dismissFindingIntentFingerprint('personal', { ...DISMISS_VARS, comment: 'edited' })
    ).not.toBe(original);
    expect(
      dismissFindingIntentFingerprint('personal', { ...DISMISS_VARS, reason: 'inaccurate' })
    ).not.toBe(original);
    expect(dismissFindingIntentFingerprint(ORG_ID, DISMISS_VARS)).not.toBe(original);
  });
});

function createFindingsTrpcStub() {
  const stub = {
    securityAgent: { listFindings: { queryKey: () => ['securityAgent', 'listFindings'] } },
    organizations: {
      securityAgent: {
        listFindings: { queryKey: () => ['organizations', 'securityAgent', 'listFindings'] },
      },
    },
  };
  return stub as never;
}

describe('buildSecurityFindingsQueryOptions (retention bound)', () => {
  it('carries a numeric maxPages for a personal scope', () => {
    const filters: ListFindingsFilters = {};
    const options = buildSecurityFindingsQueryOptions(
      createFindingsTrpcStub(),
      'personal',
      filters
    );

    expect(options.maxPages).toBe(INFINITE_QUERY_MAX_PAGES);
    expect(buildSecurityFindingsQueryKey(createFindingsTrpcStub(), 'personal', filters)).toEqual(
      options.queryKey
    );
  });

  it('carries a numeric maxPages for an organization scope', () => {
    const filters: ListFindingsFilters = {};
    const options = buildSecurityFindingsQueryOptions(createFindingsTrpcStub(), ORG_ID, filters);

    expect(typeof options.maxPages).toBe('number');
    expect(buildSecurityFindingsQueryKey(createFindingsTrpcStub(), ORG_ID, filters)).toEqual(
      options.queryKey
    );
  });
});

describe('buildSecurityFindingsQueryOptions (page failure tagging)', () => {
  const queryFnOf = (options: ReturnType<typeof buildSecurityFindingsQueryOptions>) =>
    options.queryFn as (context: { pageParam: number }) => Promise<unknown>;

  beforeEach(() => {
    personalListFindingsQueryMock.mockReset();
    orgListFindingsQueryMock.mockReset();
  });

  it('tags a later-page rejection so it differs from a page-one failure', async () => {
    const failure = new Error('later page failed');
    personalListFindingsQueryMock.mockRejectedValueOnce(failure);
    const options = buildSecurityFindingsQueryOptions(createFindingsTrpcStub(), 'personal', {});

    await expect(queryFnOf(options)({ pageParam: 50 })).rejects.toBe(failure);
    expect(isLaterInfinitePageError(failure, 0)).toBe(true);
  });

  it('leaves a page-one rejection as a page-one failure', async () => {
    const failure = new Error('page one failed');
    orgListFindingsQueryMock.mockRejectedValueOnce(failure);
    const options = buildSecurityFindingsQueryOptions(createFindingsTrpcStub(), ORG_ID, {});

    await expect(queryFnOf(options)({ pageParam: 0 })).rejects.toBe(failure);
    expect(isLaterInfinitePageError(failure, 0)).toBe(false);
    expect(isLaterInfinitePageError('failed', 0)).toBe(false);
  });
});

describe('buildSecurityFindingsQueryOptions (retention-safe pagination)', () => {
  it('advances past the trimmed pages on a sixth page (no repeated offset)', () => {
    const options = buildSecurityFindingsQueryOptions(createFindingsTrpcStub(), 'personal', {});
    const getNextPageParam = options.getNextPageParam as (
      lastPage: { findings: unknown[]; totalCount: number },
      pages: { findings: unknown[]; totalCount: number }[],
      lastPageParam: number
    ) => number | undefined;

    // React Query trims to the last 5 pages (maxPages) once a sixth page is
    // fetched; the trimmed `pages` array must not drive the next offset.
    const trimmedPages = Array.from({ length: 5 }, () => makeFindingsPage(50));

    // Page 6 was fetched with offset 250; the next offset must be 300, not 250.
    expect(getNextPageParam(makeFindingsPage(50), trimmedPages, 250)).toBe(300);
  });
});

type CapturedQueryOptions = {
  queryKey: readonly unknown[];
  enabled?: boolean;
  refetchInterval?: (query: {
    state: { data?: unknown[]; dataUpdatedAt?: number };
  }) => number | false;
};

const activeAnalysis = {
  findingState: { status: 'open' },
  status: 'running',
  remediationSummary: null,
  remediationAttempts: [],
};

function mockSecurityAnalysisQueries(params: {
  analysisData?: unknown;
  statusData?: unknown;
  analysisUpdatedAt?: number;
  statusUpdatedAt?: number;
  refetch?: ReturnType<typeof vi.fn>;
}) {
  const refetch = params.refetch ?? vi.fn();
  const analysisUpdatedAt = params.analysisUpdatedAt ?? 1;
  const statusUpdatedAt =
    params.statusUpdatedAt ?? (params.statusData === undefined ? 0 : analysisUpdatedAt + 1);
  useQueryMock.mockImplementation((options: { queryKey: readonly unknown[] }) => {
    if (options.queryKey.includes('getAnalysis')) {
      return { data: params.analysisData, refetch, dataUpdatedAt: analysisUpdatedAt };
    }
    return { data: params.statusData, refetch: vi.fn(), dataUpdatedAt: statusUpdatedAt };
  });
  return { refetch };
}

describe('useSecurityAnalysis (status polling)', () => {
  afterEach(() => {
    useQueryMock.mockReset();
  });

  it('polls getFindingStatuses while active and leaves getAnalysis without refetchInterval', () => {
    mockSecurityAnalysisQueries({
      analysisData: activeAnalysis,
      statusData: [{ status: 'open', analysisStatus: 'running', remediationStatus: null }],
    });

    useSecurityAnalysis('personal', FINDING_ID);

    const calls = useQueryMock.mock.calls.map(([options]) => options as CapturedQueryOptions);
    const analysisCalls = calls.filter(options => options.queryKey.includes('getAnalysis'));
    const statusCalls = calls.filter(options => options.queryKey.includes('getFindingStatuses'));

    expect(analysisCalls).toHaveLength(2);
    for (const options of analysisCalls) {
      expect(options).not.toHaveProperty('refetchInterval');
    }

    const personalStatus = statusCalls.find(options => options.queryKey[0] === 'securityAgent');
    const orgStatus = statusCalls.find(options => options.queryKey[0] === 'organizations');
    expect(personalStatus?.enabled).toBe(true);
    expect(orgStatus?.enabled).toBe(false);

    const refetchInterval = personalStatus?.refetchInterval;
    expect(refetchInterval).toBeTypeOf('function');
    expect(
      refetchInterval?.({
        state: {
          data: [{ analysisStatus: 'running', remediationStatus: null }],
          dataUpdatedAt: 2,
        },
      })
    ).toBe(3000);
    expect(
      refetchInterval?.({
        state: {
          data: [{ analysisStatus: 'completed', remediationStatus: 'pr_opened' }],
          dataUpdatedAt: 2,
        },
      })
    ).toBe(false);
    expect(
      refetchInterval?.({
        state: {
          data: undefined,
          dataUpdatedAt: 0,
        },
      })
    ).toBe(3000);
    expect(
      refetchInterval?.({
        state: {
          data: [],
          dataUpdatedAt: 2,
        },
      })
    ).toBe(false);
    expect(
      refetchInterval?.({
        state: {
          data: [],
          dataUpdatedAt: 0,
        },
      })
    ).toBe(3000);
    expect(
      refetchInterval?.({
        state: {
          data: [],
          dataUpdatedAt: 1,
        },
      })
    ).toBe(3000);
    expect(
      refetchInterval?.({
        state: {
          data: [{ analysisStatus: 'completed', remediationStatus: 'pr_opened' }],
          dataUpdatedAt: 0,
        },
      })
    ).toBe(3000);
    expect(
      refetchInterval?.({
        state: {
          data: [{ analysisStatus: 'completed', remediationStatus: 'pr_opened' }],
          dataUpdatedAt: 1,
        },
      })
    ).toBe(3000);
    expect(
      refetchInterval?.({
        state: {
          data: [{ analysisStatus: 'completed', remediationStatus: 'queued' }],
          dataUpdatedAt: 2,
        },
      })
    ).toBe(3000);
  });

  it.each([
    [
      'finding status',
      activeAnalysis,
      { status: 'fixed', analysisStatus: 'running', remediationStatus: null },
    ],
    [
      'analysis status',
      activeAnalysis,
      { status: 'open', analysisStatus: 'completed', remediationStatus: null },
    ],
    [
      'remediation status',
      {
        ...activeAnalysis,
        remediationSummary: { status: 'queued', latestAttempt: null },
      },
      { status: 'open', analysisStatus: 'running', remediationStatus: 'failed' },
    ],
  ])('refetches getAnalysis when %s changes', (_field, analysisData, statusData) => {
    const { refetch } = mockSecurityAnalysisQueries({
      analysisData,
      statusData: [statusData],
    });

    useSecurityAnalysis('personal', FINDING_ID);

    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('does not refetch getAnalysis when status fields are unchanged', () => {
    const { refetch } = mockSecurityAnalysisQueries({
      analysisData: activeAnalysis,
      statusData: [{ status: 'open', analysisStatus: 'running', remediationStatus: null }],
    });

    useSecurityAnalysis('personal', FINDING_ID);

    expect(refetch).not.toHaveBeenCalled();
  });

  it('refetches getAnalysis once when a newer successful status response is empty', () => {
    const { refetch } = mockSecurityAnalysisQueries({
      analysisData: activeAnalysis,
      statusData: [],
      analysisUpdatedAt: 1,
      statusUpdatedAt: 2,
    });

    useSecurityAnalysis('personal', FINDING_ID);

    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('does not refetch getAnalysis while disabled', () => {
    const { refetch } = mockSecurityAnalysisQueries({
      analysisData: activeAnalysis,
      statusData: [{ status: 'fixed', analysisStatus: 'completed', remediationStatus: null }],
      analysisUpdatedAt: 1,
      statusUpdatedAt: 2,
    });

    useSecurityAnalysis('personal', FINDING_ID, false);

    expect(refetch).not.toHaveBeenCalled();
  });

  it('does not refetch from a status snapshot older than the analysis', () => {
    const { refetch } = mockSecurityAnalysisQueries({
      analysisData: activeAnalysis,
      statusData: [{ status: 'fixed', analysisStatus: 'completed', remediationStatus: null }],
      analysisUpdatedAt: 2,
      statusUpdatedAt: 1,
    });

    useSecurityAnalysis('personal', FINDING_ID);

    expect(refetch).not.toHaveBeenCalled();
  });

  it('does not refetch from a stale empty status response', () => {
    const { refetch } = mockSecurityAnalysisQueries({
      analysisData: activeAnalysis,
      statusData: [],
      analysisUpdatedAt: 2,
      statusUpdatedAt: 1,
    });

    useSecurityAnalysis('personal', FINDING_ID);

    expect(refetch).not.toHaveBeenCalled();
  });
});

const makeFindingsPage = (count: number) => ({
  findings: Array.from({ length: count }, (_, i) => ({ id: `f-${i}` })),
  totalCount: 400,
});
