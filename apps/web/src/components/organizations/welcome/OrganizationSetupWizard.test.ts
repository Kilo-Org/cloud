import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { OrganizationSetupWizard as OrganizationSetupWizardComponent } from './OrganizationSetupWizard';
import {
  CHECKLIST_REFETCH_FRESHNESS_MS,
  createChecklistRefetchCoalescer,
} from './checklist-refetch-coalescer';
import {
  deferred,
  installDom,
  mockElement,
  type MockElementProps,
} from './organization-setup-wizard-test-helpers';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type ChecklistResult = {
  data?: {
    steps: { key: string; done: boolean }[];
    completedCount: number;
    totalCount: number;
    connectedPlatform: 'github' | null;
  };
  isError?: boolean;
};

const checklistData = {
  steps: [
    { key: 'source-control', done: false },
    { key: 'code-reviewer', done: false },
    { key: 'invite-team', done: false },
  ],
  completedCount: 0,
  totalCount: 3,
  connectedPlatform: null,
};

const mockReplace = jest.fn<(href: string, options?: { scroll?: boolean }) => void>();
const mockPush = jest.fn<(href: string, options?: { scroll?: boolean }) => void>();
let mockSearchParams = new URLSearchParams();

const mockChecklistRefetch = jest.fn<
  (options?: { cancelRefetch?: boolean }) => Promise<ChecklistResult>
>(() => Promise.resolve({ data: checklistData, isError: false }));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useSearchParams: () => mockSearchParams,
}));
jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: () => () => null,
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: MockElementProps) =>
    mockElement('a', { href, ...props }, children),
}));
jest.mock('next/image', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
  motion: new Proxy(
    {},
    {
      get:
        () =>
        ({ children }: { children?: React.ReactNode }) =>
          children ?? null,
    }
  ),
  useReducedMotion: () => false,
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __query?: string }) => {
    if (options?.__query === 'checklist') {
      return {
        data: checklistData,
        isLoading: false,
        isError: false,
        isFetching: false,
        error: null,
        refetch: mockChecklistRefetch,
      };
    }
    return {
      data: undefined,
      isLoading: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: jest.fn(),
    };
  },
  useMutation: () => ({
    mutateAsync: jest.fn(() => Promise.resolve()),
    isPending: false,
  }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      getOnboardingChecklist: {
        queryOptions: () => ({ queryKey: ['checklist'], __query: 'checklist' }),
      },
      getOnboardingSummary: {
        queryOptions: () => ({ queryKey: ['summary'], __query: 'summary' }),
      },
      reviewAgent: {
        toggleReviewAgent: {
          mutationOptions: () => ({}),
        },
      },
    },
  }),
}));
jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
  AlertTitle: ({ children, ...props }: MockElementProps) => mockElement('strong', props, children),
  AlertDescription: ({ children, ...props }: MockElementProps) =>
    mockElement('div', props, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: MockElementProps) => mockElement('button', props, children),
}));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
  CardContent: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
  CardHeader: ({ children, ...props }: MockElementProps) => mockElement('div', props, children),
}));
jest.mock('@/components/organizations/members/InviteMemberDialog', () => ({
  InviteMemberDialog: () => null,
}));
jest.mock('@/components/organizations/OrganizationContext', () => ({
  useUserOrganizationRole: () => 'owner',
}));
jest.mock('@/components/auth/OpenInExtensionButton', () => ({
  OpenInExtensionButton: () => null,
}));

let OrganizationSetupWizard: typeof OrganizationSetupWizardComponent;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ OrganizationSetupWizard } = await import('./OrganizationSetupWizard'));
  } finally {
    dom.cleanup();
  }
});

describe('OrganizationSetupWizard return refetch coalescing', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let domWindow: ReturnType<typeof installDom>['window'];
  let domDocument: Document;

  beforeEach(() => {
    mockReplace.mockReset();
    mockPush.mockReset();
    mockChecklistRefetch.mockReset();
    mockChecklistRefetch.mockImplementation(() =>
      Promise.resolve({ data: checklistData, isError: false })
    );
    mockSearchParams = new URLSearchParams();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function flush(rounds = 3) {
    for (let index = 0; index < rounds; index += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function renderWizard(organizationId = 'org-1') {
    if (!root) {
      const dom = installDom();
      cleanup = dom.cleanup;
      domWindow = dom.window;
      domDocument = dom.document;
      root = createRoot(dom.container);
    }
    await act(async () => {
      root?.render(createElement(OrganizationSetupWizard, { organizationId }));
    });
    await flush();
  }

  it('shares one in-flight refetch across focus and visibilitychange events', async () => {
    const pending = deferred<ChecklistResult>();
    mockChecklistRefetch.mockImplementation(() => pending.promise);
    await renderWizard();

    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event('focus'));
      domDocument.dispatchEvent(new domWindow.Event('visibilitychange'));
    });

    expect(mockChecklistRefetch).toHaveBeenCalledTimes(1);
    expect(mockChecklistRefetch).toHaveBeenCalledWith({ cancelRefetch: false });

    await act(async () => {
      pending.resolve({ data: checklistData, isError: false });
      await pending.promise;
    });
    await flush();

    // Subsequent focus within the freshness window reuses the cached result.
    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event('focus'));
    });
    await flush();

    expect(mockChecklistRefetch).toHaveBeenCalledTimes(1);
  });

  it('coalesces GitHub return handling with focus and visibilitychange events', async () => {
    mockSearchParams = new URLSearchParams({ github_install: 'success' });
    const pending = deferred<ChecklistResult>();
    mockChecklistRefetch.mockImplementation(() => pending.promise);
    await renderWizard();

    expect(mockChecklistRefetch).toHaveBeenCalledTimes(1);
    expect(mockChecklistRefetch).toHaveBeenCalledWith({ cancelRefetch: false });

    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event('focus'));
      domDocument.dispatchEvent(new domWindow.Event('visibilitychange'));
    });

    expect(mockChecklistRefetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({
        data: {
          ...checklistData,
          steps: checklistData.steps.map(step =>
            step.key === 'source-control' ? { ...step, done: true } : step
          ),
          completedCount: 1,
        },
        isError: false,
      });
      await pending.promise;
    });
    await flush();

    expect(mockReplace).toHaveBeenCalled();
  });

  it('resets the freshness window when the organization changes', async () => {
    await renderWizard('org-1');
    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event('focus'));
    });
    await flush();
    expect(mockChecklistRefetch).toHaveBeenCalledTimes(1);

    await renderWizard('org-2');
    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event('focus'));
    });
    await flush();

    expect(mockChecklistRefetch).toHaveBeenCalledTimes(2);
  });
});

describe('createChecklistRefetchCoalescer', () => {
  it('refetches after the freshness window elapses', async () => {
    let now = 1000;
    const requestRefetch = jest.fn(() => Promise.resolve({ data: checklistData, isError: false }));
    const coalescer = createChecklistRefetchCoalescer({
      refetch: requestRefetch,
      now: () => now,
    });

    await coalescer.refetch();
    now += CHECKLIST_REFETCH_FRESHNESS_MS - 1;
    await coalescer.refetch();
    expect(requestRefetch).toHaveBeenCalledTimes(1);

    now += 1;
    await coalescer.refetch();
    expect(requestRefetch).toHaveBeenCalledTimes(2);
  });

  it('does not cache rejected, error, or missing-data results', async () => {
    const error = new Error('boom');
    const requestRefetch = jest
      .fn<() => Promise<ChecklistResult>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ data: undefined, isError: false })
      .mockResolvedValueOnce({ data: checklistData, isError: true })
      .mockResolvedValueOnce({ data: checklistData, isError: false });
    const coalescer = createChecklistRefetchCoalescer({ refetch: requestRefetch });

    await expect(coalescer.refetch()).rejects.toBe(error);
    await coalescer.refetch();
    await coalescer.refetch();
    await coalescer.refetch();

    expect(requestRefetch).toHaveBeenCalledTimes(4);
  });

  it('reset() clears in-flight and cached state and ignores stale completions', async () => {
    const pending = deferred<ChecklistResult>();
    const requestRefetch = jest
      .fn<() => Promise<ChecklistResult>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ data: checklistData, isError: false });
    const coalescer = createChecklistRefetchCoalescer({ refetch: requestRefetch });

    const first = coalescer.refetch();
    coalescer.reset();
    pending.resolve({ data: checklistData, isError: false });
    await first;

    // The reset invalidated the first completion, so it did not populate the cache.
    await coalescer.refetch();
    expect(requestRefetch).toHaveBeenCalledTimes(2);
  });
});
