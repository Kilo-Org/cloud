import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QueryClient as QueryClientClass } from '@tanstack/react-query';
import type { OrgKiloPassDetail as OrgKiloPassDetailComponent } from './OrgKiloPassDetail';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MutationOptions = {
  mutationName: string;
  onSuccess?: (...args: unknown[]) => unknown;
};

type MutationHandle = MutationOptions & {
  mutate: (variables: unknown) => void;
  isPending: boolean;
};

type Allocation = {
  organizationId: string;
  organizationName: string;
  kind: 'parent' | 'child';
  passCount: number;
};

type DetailData = {
  commercialState: string;
  processingCondition: null;
  paidSeatCount: number;
  nextPaidSeatCount: number;
  paidThrough: null;
  currentWindow: null;
  nextWindowStartsAt: null;
  currentAllocations: Allocation[];
  nextAllocations: Allocation[];
  latestRun: null;
  planVersion: number;
};

type ViewProps = {
  isEditing: boolean;
  stalePlanMessage?: string;
  editingAllocations: Allocation[];
  onEditDistribution: () => void;
  onChildAllocationChange: (childOrganizationId: string, passCount: number) => void;
  onSaveDistribution: () => void;
  onRefreshPlan: () => void;
};

const { QueryClient } = jest.requireActual<{ QueryClient: typeof QueryClientClass }>(
  '@tanstack/react-query'
);
const mockQueryClient = new QueryClient();
const mockInvalidateQueries = jest.spyOn(mockQueryClient, 'invalidateQueries');
const mockUpdateAllocationMutate = jest.fn();
const mockRefetch = jest.fn<() => Promise<{ isError: boolean; data: DetailData }>>();
const mockUseMutation = jest.fn((options: MutationOptions): MutationHandle => ({
  ...options,
  mutate: options.mutationName === 'updateAllocation' ? mockUpdateAllocationMutate : jest.fn(),
  isPending: false,
}));
let mockCapturedViewProps: ViewProps | undefined;
let mockDetailData: DetailData = {
  commercialState: 'active',
  processingCondition: null,
  paidSeatCount: 1,
  nextPaidSeatCount: 1,
  paidThrough: null,
  currentWindow: null,
  nextWindowStartsAt: null,
  currentAllocations: [],
  nextAllocations: [],
  latestRun: null,
  planVersion: 1,
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockDetailData,
    isError: false,
    isPending: false,
    refetch: mockRefetch,
  }),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: MutationOptions) => mockUseMutation(options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const query = (path: string[]) => ({
    queryKey: (input?: unknown) => queryKey(path, input),
    queryOptions: (input?: unknown) => ({ queryKey: queryKey(path, input) }),
  });
  const mutation = (mutationName: string) => ({
    mutationOptions: (options: Record<string, unknown>) => ({ ...options, mutationName }),
  });
  const kiloPass = {
    pathKey: () => [['organizations', 'kiloPass']],
    detail: query(['organizations', 'kiloPass', 'detail']),
    summary: query(['organizations', 'kiloPass', 'summary']),
    billingHistory: query(['organizations', 'kiloPass', 'billingHistory']),
    updateAllocation: mutation('updateAllocation'),
    cancel: mutation('cancel'),
    resume: mutation('resume'),
    retryRun: mutation('retryRun'),
    reconcilePayment: mutation('reconcilePayment'),
  };

  return {
    useTRPC: () => ({
      organizations: { kiloPass },
    }),
  };
});

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('./OrgKiloPassDetailView', () => ({
  OrgKiloPassDetailView: (props: ViewProps) => {
    mockCapturedViewProps = props;
    return null;
  },
}));
jest.mock('../useOpenBillingPortal', () => ({
  useOpenBillingPortal: () => ({
    openBillingPortal: jest.fn(),
    isOpeningPortal: false,
  }),
}));
jest.mock('./mappers', () => ({
  toCondition: () => null,
  toCurrentAllocations: () => [],
  toDetailPresentation: () => ({ terms: [], cadence: 'monthly' }),
}));

let OrgKiloPassDetail: typeof OrgKiloPassDetailComponent;

beforeAll(async () => {
  ({ OrgKiloPassDetail } = await import('./OrgKiloPassDetail'));
});

beforeEach(() => {
  mockUseMutation.mockClear();
  mockInvalidateQueries.mockClear();
  mockUpdateAllocationMutate.mockClear();
  mockRefetch.mockReset();
  mockCapturedViewProps = undefined;
  mockDetailData = {
    commercialState: 'active',
    processingCondition: null,
    paidSeatCount: 1,
    nextPaidSeatCount: 1,
    paidThrough: null,
    currentWindow: null,
    nextWindowStartsAt: null,
    currentAllocations: [],
    nextAllocations: [],
    latestRun: null,
    planVersion: 1,
  };
});

function readMutations(
  organizationId = '00000000-0000-4000-8000-000000000001'
): Map<string, MutationOptions> {
  renderToStaticMarkup(
    React.createElement(OrgKiloPassDetail, {
      organizationId,
      organizationName: 'Example Org',
    })
  );
  const mutations = new Map<string, MutationOptions>();
  for (const [options] of mockUseMutation.mock.calls) {
    mutations.set(options.mutationName, options);
  }
  return mutations;
}

function invalidatedKeys(): unknown[] {
  return mockInvalidateQueries.mock.calls.map(
    (call: unknown[]) => (call[0] as { queryKey: unknown }).queryKey
  );
}

const keysForOrganization = (organizationId: string) => ({
  detail: [['organizations', 'kiloPass', 'detail'], { input: { organizationId }, type: 'query' }],
  summary: [['organizations', 'kiloPass', 'summary'], { input: { organizationId }, type: 'query' }],
  billingHistory: [
    ['organizations', 'kiloPass', 'billingHistory'],
    { input: { organizationId }, type: 'query' },
  ],
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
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
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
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

type Mounted = { container: HTMLElement; root?: Root; cleanup: () => void };

let mounted: Mounted | undefined;

function mountDetail() {
  const dom = installDom();
  const entry: Mounted = {
    container: dom.container,
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(
      createElement(OrgKiloPassDetail, {
        organizationId: '00000000-0000-4000-8000-000000000001',
        organizationName: 'Example Org',
      })
    );
  });
  return entry;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

const childId = '00000000-0000-4000-8000-000000000002';

function makeDetail(planVersion: number, childPassCount: number): DetailData {
  return {
    commercialState: 'active',
    processingCondition: null,
    paidSeatCount: 5,
    nextPaidSeatCount: 5,
    paidThrough: null,
    currentWindow: null,
    nextWindowStartsAt: null,
    currentAllocations: [
      {
        organizationId: childId,
        organizationName: 'Child Org',
        kind: 'child',
        passCount: childPassCount,
      },
    ],
    nextAllocations: [
      {
        organizationId: childId,
        organizationName: 'Child Org',
        kind: 'child',
        passCount: childPassCount,
      },
    ],
    latestRun: null,
    planVersion,
  };
}

function childPassCount(props: ViewProps | undefined) {
  return props?.editingAllocations.find(allocation => allocation.organizationId === childId)
    ?.passCount;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('OrgKiloPassDetail allocation draft plan versions', () => {
  it('keeps a draft bound to the plan version it was opened with across a refetch', () => {
    mockDetailData = makeDetail(1, 1);
    mountDetail();

    act(() => mockCapturedViewProps?.onEditDistribution());
    expect(mockCapturedViewProps?.isEditing).toBe(true);

    mockDetailData = makeDetail(2, 4);
    act(() => mockCapturedViewProps?.onChildAllocationChange(childId, 2));

    expect(mockCapturedViewProps?.stalePlanMessage).toBeTruthy();
    expect(childPassCount(mockCapturedViewProps)).toBe(2);

    act(() => mockCapturedViewProps?.onSaveDistribution());
    expect(mockUpdateAllocationMutate).toHaveBeenCalledWith({
      organizationId: '00000000-0000-4000-8000-000000000001',
      expectedPlanVersion: 1,
      allocations: [{ childOrganizationId: childId, passCount: 2 }],
    });
  });

  it('does not clear a stale plan when a refresh returns cached data with an error', async () => {
    mockDetailData = makeDetail(1, 1);
    mountDetail();

    act(() => mockCapturedViewProps?.onEditDistribution());
    mockDetailData = makeDetail(2, 4);
    act(() => mockCapturedViewProps?.onChildAllocationChange(childId, 2));
    expect(mockCapturedViewProps?.stalePlanMessage).toBeTruthy();

    mockRefetch.mockResolvedValue({ isError: true, data: makeDetail(3, 5) });
    act(() => mockCapturedViewProps?.onRefreshPlan());
    await flush();

    expect(mockCapturedViewProps?.stalePlanMessage).toBeTruthy();
    expect(childPassCount(mockCapturedViewProps)).toBe(2);

    act(() => mockCapturedViewProps?.onSaveDistribution());
    expect(mockUpdateAllocationMutate).toHaveBeenCalledWith({
      organizationId: '00000000-0000-4000-8000-000000000001',
      expectedPlanVersion: 1,
      allocations: [{ childOrganizationId: childId, passCount: 2 }],
    });
  });

  it('replaces the draft allocations and plan version after a successful refresh', async () => {
    mockDetailData = makeDetail(1, 1);
    mountDetail();

    act(() => mockCapturedViewProps?.onEditDistribution());
    mockDetailData = makeDetail(2, 4);
    act(() => mockCapturedViewProps?.onChildAllocationChange(childId, 2));
    expect(mockCapturedViewProps?.stalePlanMessage).toBeTruthy();

    mockRefetch.mockImplementation(async () => {
      mockDetailData = makeDetail(3, 5);
      return { isError: false, data: mockDetailData };
    });
    act(() => mockCapturedViewProps?.onRefreshPlan());
    await flush();

    expect(mockCapturedViewProps?.stalePlanMessage).toBeUndefined();
    expect(childPassCount(mockCapturedViewProps)).toBe(5);

    act(() => mockCapturedViewProps?.onSaveDistribution());
    expect(mockUpdateAllocationMutate).toHaveBeenCalledWith({
      organizationId: '00000000-0000-4000-8000-000000000001',
      expectedPlanVersion: 3,
      allocations: [{ childOrganizationId: childId, passCount: 5 }],
    });
  });
});

describe('OrgKiloPassDetail cache invalidation', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const keys = keysForOrganization(organizationId);

  it.each(['updateAllocation', 'cancel', 'resume', 'retryRun'])(
    '%s invalidates only detail and summary for the active organization',
    async mutationName => {
      const mutation = readMutations(organizationId).get(mutationName);
      if (!mutation) throw new Error(`missing mutation ${mutationName}`);

      await mutation.onSuccess?.();

      expect(invalidatedKeys()).toEqual(expect.arrayContaining([keys.detail, keys.summary]));
      expect(invalidatedKeys()).toHaveLength(2);
      expect(invalidatedKeys()).not.toContainEqual(keys.billingHistory);
      expect(invalidatedKeys()).not.toContainEqual([['organizations', 'kiloPass']]);
    }
  );

  it('reconcilePayment invalidates detail, summary, and billingHistory when activated', async () => {
    const mutation = readMutations(organizationId).get('reconcilePayment');
    if (!mutation) throw new Error('missing reconciliation mutation');

    await mutation.onSuccess?.({ activated: true });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([keys.detail, keys.summary, keys.billingHistory])
    );
    expect(invalidatedKeys()).toHaveLength(3);
  });

  it('reconcilePayment does not invalidate when the payment was not activated', async () => {
    const mutation = readMutations(organizationId).get('reconcilePayment');
    if (!mutation) throw new Error('missing reconciliation mutation');

    await mutation.onSuccess?.({ activated: false });

    expect(invalidatedKeys()).toEqual([]);
  });
});
