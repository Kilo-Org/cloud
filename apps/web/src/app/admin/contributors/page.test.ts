import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type ContributorChampionsAdminPageComponent from './page';

const mockEnrolledRows = [
  {
    contributorId: 'contributor-enrolled',
    githubLogin: 'enrolled-dev',
    githubProfileUrl: 'https://github.com/enrolled-dev',
    email: 'enrolled@example.com',
    linkedUserId: 'user-enrolled',
    linkedUserName: 'Enrolled Dev',
    contributionsAllTime: 4,
    contributions30d: 1,
    contributions90d: 1,
    suggestedTier: 'contributor',
    selectedTier: 'contributor',
    enrolledTier: 'contributor',
    enrolledAt: '2026-01-01T00:00:00.000Z',
    creditAmountUsd: 0,
    creditsLastGrantedAt: null,
    linkedKiloUserId: 'user-enrolled',
    hasGithubIntegration: true,
  },
];

const mockReviewRows = [
  {
    contributorId: 'contributor-review',
    githubLogin: 'review-dev',
    githubProfileUrl: 'https://github.com/review-dev',
    email: 'review@example.com',
    linkedUserId: 'user-review',
    linkedUserName: 'Review Dev',
    contributionsAllTime: 6,
    contributions30d: 2,
    contributions90d: 2,
    suggestedTier: 'ambassador',
    selectedTier: 'ambassador',
    enrolledTier: null,
    enrolledAt: null,
    creditAmountUsd: null,
    creditsLastGrantedAt: null,
    linkedKiloUserId: 'user-review',
    hasGithubIntegration: false,
  },
];

const mockZeroContributionRows = [
  {
    contributorId: 'contributor-zero',
    githubLogin: 'zero-dev',
    githubProfileUrl: 'https://github.com/zero-dev',
    email: 'zero@example.com',
    linkedUserId: null,
    linkedUserName: null,
    contributionsAllTime: 0,
    contributions30d: 0,
    contributions90d: 0,
    suggestedTier: null,
    selectedTier: null,
    enrolledTier: null,
    enrolledAt: null,
    creditAmountUsd: null,
    creditsLastGrantedAt: null,
    linkedKiloUserId: null,
    hasGithubIntegration: false,
  },
];

const mockPermission = { canManageCredits: false, isPermissionResolved: false };
const mockQueryKeys: Array<unknown[] | undefined> = [];
const mockSearchKiloUserCalls: Array<{ query?: string }> = [];
const mockSearchKiloUserQueryStates: Array<{ enabled?: boolean; query?: string }> = [];
const mockInvalidateQueries = jest.fn();
const mockMutateCalls: unknown[] = [];
const mockMutateAsyncCalls: unknown[] = [];
const mockMutationOptions: Record<
  string,
  { onSuccess?: (value?: unknown, variables?: unknown) => void }
> = {};
let mockLeaderboardData = [...mockEnrolledRows, ...mockReviewRows, ...mockZeroContributionRows];
const mockSetQueryData =
  jest.fn<
    (key: unknown, updater: (actual: typeof mockLeaderboardData | undefined) => unknown) => unknown
  >();

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey?: unknown[]; enabled?: boolean; query?: string }) => {
    mockQueryKeys.push(options.queryKey);
    if (options.queryKey?.[0] === 'contributor-user-search') {
      mockSearchKiloUserQueryStates.push({ enabled: options.enabled, query: options.query });
    }
    return {
      data: options.queryKey?.[0] === 'contributor-leaderboard' ? mockLeaderboardData : [],
      isLoading: false,
    };
  },
  useMutation: (options: {
    name?: string;
    onSuccess?: (value?: unknown, variables?: unknown) => void;
  }) => {
    if (options.name) mockMutationOptions[options.name] = options;
    return {
      isPending: false,
      mutate: (value?: unknown) => {
        mockMutateCalls.push(value);
        options?.onSuccess?.(value, value);
      },
      mutateAsync: async (value?: unknown) => {
        mockMutateAsyncCalls.push(value);
        options?.onSuccess?.(value, value);
      },
    };
  },
  useQueryClient: () => ({
    invalidateQueries: mockInvalidateQueries,
    setQueryData: mockSetQueryData,
  }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      contributorChampions: {
        leaderboard: {
          queryOptions: () => ({ queryKey: ['contributor-leaderboard'] }),
          queryKey: () => ['contributor-leaderboard'],
        },
        reviewQueue: {
          queryOptions: () => ({ queryKey: ['contributor-review-queue'] }),
          queryKey: () => ['contributor-review-queue'],
        },
        enrolledList: {
          queryOptions: () => ({ queryKey: ['contributor-enrolled-list'] }),
          queryKey: () => ['contributor-enrolled-list'],
        },
        contributionDrillIn: {
          queryOptions: () => ({ queryKey: ['contributor-drill-in'] }),
        },
        searchKiloUsers: {
          queryOptions: (input?: { query?: string }) => {
            mockSearchKiloUserCalls.push(input ?? {});
            return { queryKey: ['contributor-user-search'], query: input?.query };
          },
        },
        syncNow: { mutationOptions: (options: object) => ({ ...options, name: 'syncNow' }) },
        enroll: { mutationOptions: (options: object) => ({ ...options, name: 'enroll' }) },
        upgradeTier: {
          mutationOptions: (options: object) => ({ ...options, name: 'upgradeTier' }),
        },
        manualEnroll: {
          mutationOptions: (options: object) => ({ ...options, name: 'manualEnroll' }),
        },
        setSelectedTier: {
          mutationOptions: (options: object) => ({ ...options, name: 'setSelectedTier' }),
        },
      },
    },
  }),
}));
jest.mock('@/components/ui/input', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
      react.createElement('input', { ...props, onInput: onChange }),
  };
});
jest.mock('@/app/admin/useAdminCreditManagementPermission', () => ({
  useAdminCreditManagementPermission: () => mockPermission,
}));
jest.mock('next/link', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children, ...props }: React.ComponentProps<'a'>) =>
      react.createElement('a', props, children),
  };
});
jest.mock('@/app/admin/components/AdminPage', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children, buttons }: { children?: React.ReactNode; buttons?: React.ReactNode }) =>
      react.createElement('main', null, buttons, children),
  };
});
jest.mock('@/components/ui/breadcrumb', () => {
  const react = jest.requireActual<typeof React>('react');
  const span = ({ children }: { children?: React.ReactNode }) =>
    react.createElement('span', null, children);
  return {
    BreadcrumbItem: span,
    BreadcrumbPage: span,
    BreadcrumbLink: span,
    BreadcrumbSeparator: () => null,
  };
});
jest.mock('@/components/ui/dialog', () => {
  const react = jest.requireActual<typeof React>('react');
  const block =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      react.createElement(tag, null, children);
  return {
    Dialog: ({ children, open }: { children?: React.ReactNode; open?: boolean }) =>
      open ? react.createElement(react.Fragment, null, children) : null,
    DialogContent: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', { role: 'dialog' }, children),
    DialogHeader: block('div'),
    DialogFooter: block('div'),
    DialogTitle: block('div'),
    DialogDescription: block('div'),
    DialogClose: ({ children }: { children?: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const noteText =
  'Read-only: the credit manager permission is required to enroll or upgrade contributors.';

describe('ContributorChampionsAdminPage credit grants', () => {
  let root: Root;
  let container: HTMLElement;
  let cleanup: () => void;
  let Page: typeof ContributorChampionsAdminPageComponent;

  beforeEach(async () => {
    mockQueryKeys.length = 0;
    mockSearchKiloUserCalls.length = 0;
    mockSearchKiloUserQueryStates.length = 0;
    mockInvalidateQueries.mockClear();
    mockSetQueryData.mockReset();
    mockMutateCalls.length = 0;
    mockMutateAsyncCalls.length = 0;
    mockLeaderboardData = [...mockEnrolledRows, ...mockReviewRows, ...mockZeroContributionRows];
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    // Radix Select portals its closed content into `new DocumentFragment()`, and
    // linkedom exposes DocumentFragment only as an illegal `new` facade, so hand
    // the constructor back a real document fragment.
    const DocumentFragment = function DocumentFragment() {
      return document.createDocumentFragment();
    };
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      DocumentFragment,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    // Linkedom globals must exist before React DOM and the page module evaluate,
    // so both imports are dynamic on purpose.
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    const {
      default: ContributorChampionsAdminPage,
    }: {
      default: typeof ContributorChampionsAdminPageComponent;
    } = await import('./page');
    Page = ContributorChampionsAdminPage;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Page)));
  }

  function buttons(): HTMLButtonElement[] {
    return Array.from(container.querySelectorAll('button'));
  }

  function buttonContaining(text: string): HTMLButtonElement {
    const match = buttons().find(button => (button.textContent ?? '').includes(text));
    if (!match) throw new Error(`Button containing "${text}" missing`);
    return match;
  }

  function buttonWithTitle(title: string): HTMLButtonElement {
    const match = container.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
    if (!match) throw new Error(`Button titled "${title}" missing`);
    return match;
  }

  function section(heading: string): HTMLElement {
    const match = Array.from(container.querySelectorAll('section')).find(
      element => element.querySelector('h2')?.textContent === heading
    );
    if (!match) throw new Error(`Section "${heading}" missing`);
    return match;
  }

  it('enables the credit-granting controls for an operator with the credit manager permission', () => {
    mockPermission.canManageCredits = true;
    mockPermission.isPermissionResolved = true;
    render();

    expect(buttonContaining('Manual enroll').disabled).toBe(false);
    expect(buttonWithTitle('Add contributor as ambassador').disabled).toBe(false);
    expect(buttonContaining('Upgrade to…').disabled).toBe(false);
    expect(section('Enrolled').textContent).not.toContain(noteText);
    const reviewQueueText = section('Review Queue').textContent;
    expect(reviewQueueText).not.toContain(noteText);
    expect(reviewQueueText).toContain('$50/mo');
    expect(reviewQueueText).not.toContain('$150/mo');
  });

  it('disables the credit-granting controls for a plain admin', () => {
    mockPermission.canManageCredits = false;
    mockPermission.isPermissionResolved = true;
    render();

    const manualEnroll = buttonContaining('Manual enroll');
    expect(manualEnroll.disabled).toBe(true);
    expect(manualEnroll.title).toBe(noteText);
    const upgradeSelect = buttonContaining('Upgrade to…');
    expect(upgradeSelect.disabled).toBe(true);
    expect(upgradeSelect.title).toBe(noteText);
    expect(container.textContent).toContain(noteText);

    const enrolledSection = section('Enrolled');
    const reviewQueueSection = section('Review Queue');
    expect(enrolledSection.textContent).toContain(noteText);
    expect(reviewQueueSection.textContent).toContain(noteText);

    const enrollButton = reviewQueueSection.querySelector<HTMLButtonElement>(
      `button[title="${noteText}"]`
    );
    if (!enrollButton) throw new Error('Enroll button permission hint missing');
    expect(enrollButton.disabled).toBe(true);

    act(() => manualEnroll.click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('treats an unresolved permission query as unprivileged', () => {
    mockPermission.canManageCredits = true;
    mockPermission.isPermissionResolved = false;
    render();

    expect(buttonContaining('Manual enroll').disabled).toBe(true);
    expect(buttonContaining('Upgrade to…').disabled).toBe(true);
    expect(section('Enrolled').textContent).toContain(noteText);
    expect(section('Review Queue').textContent).toContain(noteText);

    const enrollButton = section('Review Queue').querySelector<HTMLButtonElement>(
      `button[title="${noteText}"]`
    );
    if (!enrollButton) throw new Error('Enroll button permission hint missing');
    expect(enrollButton.disabled).toBe(true);
  });

  it('closes the enrollment confirm button when the permission stops allowing credit grants', () => {
    mockPermission.canManageCredits = true;
    mockPermission.isPermissionResolved = true;
    render();

    act(() => buttonWithTitle('Add contributor as ambassador').click());
    expect(buttonContaining('Confirm enrollment').disabled).toBe(false);

    mockPermission.canManageCredits = false;
    mockPermission.isPermissionResolved = true;
    render();

    expect(buttonContaining('Confirm enrollment').disabled).toBe(true);
  });

  it('loads the leaderboard once and partitions it into Enrolled and Review Queue', () => {
    mockPermission.canManageCredits = false;
    mockPermission.isPermissionResolved = true;
    render();

    expect(mockQueryKeys.filter(key => key?.[0] === 'contributor-leaderboard')).toHaveLength(1);
    expect(
      mockQueryKeys.filter(
        key => key?.[0] === 'contributor-review-queue' || key?.[0] === 'contributor-enrolled-list'
      )
    ).toHaveLength(0);

    const enrolledSection = section('Enrolled');
    const reviewQueueSection = section('Review Queue');
    expect(enrolledSection.textContent).toContain('enrolled-dev');
    expect(enrolledSection.textContent).not.toContain('review-dev');
    expect(reviewQueueSection.textContent).toContain('review-dev');
    expect(reviewQueueSection.textContent).not.toContain('enrolled-dev');
    expect(enrolledSection.textContent).not.toContain('zero-dev');
    expect(reviewQueueSection.textContent).not.toContain('zero-dev');
  });

  it('invalidates only the shared leaderboard query after a successful mutation', () => {
    mockPermission.canManageCredits = false;
    mockPermission.isPermissionResolved = true;
    render();

    mockInvalidateQueries.mockClear();
    act(() => buttonContaining('Sync now').click());

    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['contributor-leaderboard'],
    });
    expect(mockMutateCalls).toHaveLength(1);
    expect(mockMutateAsyncCalls).toHaveLength(0);
  });

  it('keeps the read-only views and selected-tier control available to a plain admin', () => {
    mockPermission.canManageCredits = false;
    mockPermission.isPermissionResolved = true;
    render();

    expect(buttonContaining('Sync now').disabled).toBe(false);
    expect(buttonContaining('ambassador').disabled).toBe(false);
  });

  it('patches only the target leaderboard row when selecting a tier', () => {
    mockPermission.canManageCredits = true;
    mockPermission.isPermissionResolved = true;
    render();

    const onSuccess = mockMutationOptions.setSelectedTier.onSuccess;
    if (!onSuccess) throw new Error('setSelectedTier mutation options missing');
    const previous = [...mockLeaderboardData] as typeof mockLeaderboardData;
    mockSetQueryData.mockImplementation(
      (_key: unknown, updater: (actual: typeof mockLeaderboardData | undefined) => unknown) =>
        updater(previous)
    );
    mockInvalidateQueries.mockClear();

    act(() =>
      onSuccess(undefined, { contributorId: 'contributor-review', selectedTier: 'champion' })
    );

    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockSetQueryData.mock.calls[0]?.[0]).toEqual(['contributor-leaderboard']);
    const updated = mockSetQueryData.mock.results[0]?.value as typeof mockLeaderboardData;
    expect(updated).not.toBe(previous);
    expect(updated.find(row => row.contributorId === 'contributor-review')?.selectedTier).toBe(
      'champion'
    );
    expect(updated.find(row => row.contributorId === 'contributor-enrolled')).toEqual(previous[0]);
    expect(previous.find(row => row.contributorId === 'contributor-review')?.selectedTier).toBe(
      'ambassador'
    );
  });

  it('leaves the cache untouched when the tier already matches or the row is absent', () => {
    mockPermission.canManageCredits = true;
    mockPermission.isPermissionResolved = true;
    render();

    const onSuccess = mockMutationOptions.setSelectedTier.onSuccess;
    if (!onSuccess) throw new Error('setSelectedTier mutation options missing');
    const previous = [...mockLeaderboardData] as typeof mockLeaderboardData;

    expect(
      onSuccess(undefined, { contributorId: 'contributor-review', selectedTier: 'ambassador' })
    ).toBeUndefined();
    const updater = mockSetQueryData.mock.calls[0]?.[1] as (
      actual: typeof mockLeaderboardData | undefined
    ) => unknown;
    expect(updater(previous)).toBe(previous);
    expect(updater(undefined)).toBeUndefined();

    expect(
      onSuccess(undefined, { contributorId: 'missing', selectedTier: 'champion' })
    ).toBeUndefined();
    const missingUpdater = mockSetQueryData.mock.calls[1]?.[1] as (
      actual: typeof mockLeaderboardData | undefined
    ) => unknown;
    expect(missingUpdater(previous)).toBe(previous);
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
  });

  it('filters case-insensitively and preserves sorted order when filtering', () => {
    mockLeaderboardData = [
      {
        ...mockEnrolledRows[0],
        contributorId: 'contributor-zeta',
        githubLogin: 'Zeta-Dev',
        email: 'Zeta@example.com',
      },
      {
        ...mockEnrolledRows[0],
        contributorId: 'contributor-alpha',
        githubLogin: 'alpha-dev',
        email: 'alpha@example.com',
        contributionsAllTime: 10,
      },
      {
        ...mockEnrolledRows[0],
        contributorId: 'contributor-beta',
        githubLogin: 'Beta-Dev',
        email: 'beta@example.com',
        contributionsAllTime: 7,
      },
    ];
    mockPermission.canManageCredits = false;
    mockPermission.isPermissionResolved = true;
    render();

    const enrolled = section('Enrolled');
    const githubSort = Array.from(enrolled.querySelectorAll('button')).find(
      button => button.textContent === 'GitHub'
    );
    if (!githubSort) throw new Error('GitHub sort button missing');
    act(() => githubSort.click());
    act(() => githubSort.click());

    const loginOrder = () =>
      Array.from(enrolled.querySelectorAll('a'))
        .map(link => link.textContent ?? '')
        .filter(text => text.startsWith('@'))
        .map(text => text.slice(1));
    expect(loginOrder()).toEqual(['alpha-dev', 'Beta-Dev', 'Zeta-Dev']);

    const input = enrolled.querySelector<HTMLInputElement>('input[placeholder="Filter GitHub…"]');
    if (!input) throw new Error('GitHub filter input missing');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    act(() => {
      setter.call(input, 'DEV');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(loginOrder()).toEqual(['alpha-dev', 'Beta-Dev', 'Zeta-Dev']);
    expect(enrolled.textContent).toContain('Showing 1–3 of 3');

    act(() => {
      setter.call(input, 'BET');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(loginOrder()).toEqual(['Beta-Dev']);
    expect(enrolled.textContent).toContain('Showing 1–1 of 1');
  });

  it('clamps pagination when leaderboard data shrinks while on a later page', () => {
    const makeRows = (
      base: (typeof mockEnrolledRows)[number] | (typeof mockReviewRows)[number],
      prefix: string,
      count: number
    ) =>
      Array.from({ length: count }, (_, index) => ({
        ...base,
        contributorId: `${prefix}-${index + 1}`,
        githubLogin: `${prefix}-${index + 1}`,
        email: `${prefix}-${index + 1}@example.com`,
        contributionsAllTime: 100 - index,
      }));
    mockLeaderboardData = [
      ...makeRows(mockEnrolledRows[0], 'enrolled', 12),
      ...makeRows(mockReviewRows[0], 'review', 12),
    ];
    mockPermission.canManageCredits = false;
    mockPermission.isPermissionResolved = true;
    render();

    const nextPageButton = (heading: string) => {
      const match = Array.from(section(heading).querySelectorAll('button')).find(button =>
        (button.textContent ?? '').includes('Go to next page')
      );
      if (!match) throw new Error(`Next page button for ${heading} missing`);
      return match;
    };

    act(() => nextPageButton('Enrolled').click());
    act(() => nextPageButton('Review Queue').click());
    expect(section('Enrolled').textContent).toContain('Showing 11–12 of 12');
    expect(section('Enrolled').textContent).toContain('Page 2 of 2');
    expect(section('Review Queue').textContent).toContain('Showing 11–12 of 12');
    expect(section('Review Queue').textContent).toContain('Page 2 of 2');

    mockLeaderboardData = [
      ...makeRows(mockEnrolledRows[0], 'enrolled', 10),
      ...makeRows(mockReviewRows[0], 'review', 10),
    ];
    render();

    for (const heading of ['Enrolled', 'Review Queue']) {
      const text = section(heading).textContent ?? '';
      expect(text).toContain('Showing 1–10 of 10');
      expect(text).toContain('Page 1 of 1');
      expect(text).toContain(`${heading === 'Enrolled' ? 'enrolled' : 'review'}-1`);
    }
  });

  it('debounces manual-enrollment email search until input settles', () => {
    jest.useFakeTimers();
    try {
      mockPermission.canManageCredits = true;
      mockPermission.isPermissionResolved = true;
      render();

      act(() => buttonContaining('Manual enroll').click());
      const input = container.querySelector<HTMLInputElement>(
        'input[placeholder="contributor@example.com"]'
      );
      if (!input) throw new Error('Manual enrollment email input missing');
      const setValue = (value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (!setter) throw new Error('Input value setter missing');
        act(() => {
          setter.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };

      setValue('al');
      setValue('ali');

      expect(mockSearchKiloUserQueryStates.some(state => state.enabled)).toBe(false);
      expect(container.textContent).not.toContain('No matching Kilo accounts');
      expect(container.querySelector('.animate-spin')).not.toBeNull();

      act(() => {
        jest.advanceTimersByTime(299);
      });
      expect(mockSearchKiloUserQueryStates.some(state => state.enabled)).toBe(false);

      act(() => {
        jest.advanceTimersByTime(1);
      });
      expect(mockSearchKiloUserCalls.at(-1)?.query).toBe('ali');
      expect(mockSearchKiloUserQueryStates.at(-1)).toEqual({ enabled: true, query: 'ali' });
      expect(container.textContent).toContain('No matching Kilo accounts');

      setValue('   ');
      expect(mockSearchKiloUserQueryStates.at(-1)?.enabled).toBe(false);
      expect(container.textContent).not.toContain('No matching Kilo accounts');
    } finally {
      jest.useRealTimers();
    }
  });
});
