import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type OssSponsorshipPageComponent from './page';
import type {
  AddExistingOrgSection as AddExistingOrgSectionComponentType,
  SponsorshipsTable as SponsorshipsTableComponentType,
} from './page';
import type { useBrowserViewer as UseBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { sponsorshipsCsv } from './export-csv';
import { registerStepUpHandler } from '@/lib/trpc/step-up-link';

type MockSponsorship = {
  organizationName: string;
  organizationId: string;
  email: string | null;
  kiloUserId: string | null;
  hasKiloAccount: boolean;
  hasGitHubIntegration: boolean;
  hasCodeReviewsEnabled: boolean;
  isOnboardingComplete: boolean;
  hasCompletedCodeReview: boolean;
  hasKiloClawInstance: boolean;
  lastCodeReviewDate: string | null;
  tier: number | null;
  monthlyCreditsUsd: number | null;
  currentBalanceUsd: number | null;
  createdAt: string;
};

const mockSearchQueryStates: Array<{ query?: string; enabled?: boolean }> = [];
const mockSearchOptionsCalls: Array<{ query?: string }> = [];
type MockListInput = {
  limit?: number;
  offset?: number;
  search?: string;
  tier?: number;
  hasKiloAccount?: 'yes' | 'no';
  hasGitHubIntegration?: 'yes' | 'no';
  hasCodeReviewsEnabled?: 'yes' | 'no';
  isOnboardingComplete?: 'yes' | 'no';
  sortField?: string;
  sortDirection?: string;
};
const mockListInputs: MockListInput[] = [];
const mockListQueryOptionArgs: Array<Record<string, unknown> | undefined> = [];
const mockTimeline: string[] = [];
let mockStaleSearchLoading = false;
let mockSponsorships: MockSponsorship[] = [];
let mockTotal: number | null = null;
let downloadedBlobs: Blob[] = [];
let mockProcessOssCsvCalls: unknown[] = [];
let mockAddExistingOrgCalls: unknown[] = [];
let mockFetchCalls: string[] = [];
let mockFetchHandler: (url: string) => Response | Promise<Response>;
const mockCancelQueries = jest.fn<(options?: unknown) => void>();
const mockRemoveQueries = jest.fn<(options?: unknown) => void>();
const peerSignOutNotice = JSON.stringify({
  event: 'session',
  data: { trigger: 'signout' },
  timestamp: 1764331200,
});

const mockToast = {
  success: jest.fn<(message: string) => void>(),
  error: jest.fn<(message: string) => void>(),
  warning: jest.fn<(message: string) => void>(),
};

jest.mock('sonner', () => ({
  toast: mockToast,
}));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: jest.fn(),
}));
jest.mock('next/link', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children, ...props }: React.ComponentProps<'a'>) =>
      react.createElement('a', props, children),
  };
});
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    queryKey?: unknown[];
    enabled?: boolean;
    input?: MockListInput & { query?: string };
  }) => {
    if (options.queryKey?.[0] === 'oss-list') {
      mockListInputs.push(options.input ?? {});
      return {
        data: {
          items: mockSponsorships,
          total: mockTotal ?? mockSponsorships.length,
          limit: options.input?.limit ?? 50,
          offset: options.input?.offset ?? 0,
        },
        isLoading: false,
      };
    }
    if (options.queryKey?.[0] === 'oss-search') {
      mockSearchQueryStates.push({ enabled: options.enabled, query: options.input?.query });
    }
    return {
      data:
        options.input?.query === 'acme'
          ? [
              {
                id: 'org_1234567890',
                name: 'Acme Corp',
                plan: 'enterprise',
                requireSeats: true,
                suppressTrialMessaging: false,
              },
            ]
          : [],
      isLoading: options.input?.query === 'acme' && mockStaleSearchLoading,
    };
  },
  useMutation: (options: { __mutationName?: string; onSuccess?: (value?: unknown) => void }) => ({
    isPending: false,
    mutate: (value?: unknown) => {
      if (options.__mutationName === 'processOssCsv') mockProcessOssCsvCalls.push(value);
      if (options.__mutationName === 'addExistingOrgToOss') mockAddExistingOrgCalls.push(value);
      options?.onSuccess?.(value);
    },
    mutateAsync: async (value?: unknown) => {
      if (options.__mutationName === 'processOssCsv') mockProcessOssCsvCalls.push(value);
      if (options.__mutationName === 'addExistingOrgToOss') mockAddExistingOrgCalls.push(value);
      return options?.onSuccess?.(value);
    },
  }),
  useQueryClient: () => ({
    invalidateQueries: jest.fn(),
    cancelQueries: (options?: unknown) => {
      mockTimeline.push('cancel');
      mockCancelQueries(options);
    },
    removeQueries: (options?: unknown) => {
      mockTimeline.push('remove');
      mockRemoveQueries(options);
    },
    fetchQuery: async (options: { input?: MockListInput }) => {
      const input = options.input ?? {};
      mockListInputs.push(input);
      const offset = input.offset ?? 0;
      const limit = input.limit ?? 50;
      return {
        items: mockSponsorships.slice(offset, offset + limit),
        total: mockTotal ?? mockSponsorships.length,
        limit,
        offset,
      };
    },
  }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      ossSponsorship: {
        searchOrganizations: {
          queryOptions: (input: { query?: string }, options?: { enabled?: boolean }) => {
            mockSearchOptionsCalls.push(input);
            mockTimeline.push(`search:${String(options?.enabled)}`);
            return { queryKey: ['oss-search'], input, ...options };
          },
          queryKey: () => ['oss-search'],
        },
        listOssSponsorships: {
          queryOptions: (input: object, options?: Record<string, unknown>) => {
            mockListQueryOptionArgs.push(options);
            mockTimeline.push(`list:${String(options?.enabled)}`);
            return { queryKey: ['oss-list'], input };
          },
          queryKey: () => ['oss-list'],
        },
        processOssCsv: {
          mutationOptions: (options: object) => ({ ...options, __mutationName: 'processOssCsv' }),
        },
        addExistingOrgToOss: {
          mutationOptions: (options: object) => ({
            ...options,
            __mutationName: 'addExistingOrgToOss',
          }),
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
jest.mock('@/components/ui/checkbox', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Checkbox: ({ checked }: { checked?: boolean }) =>
      react.createElement('input', { type: 'checkbox', checked, readOnly: true }),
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
    DialogContent: block('div'),
    DialogDescription: block('div'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('div'),
  };
});
const { useBrowserViewer } = jest.requireMock<{ useBrowserViewer: typeof UseBrowserViewer }>(
  '@/components/auth/UtsSessionProvider'
);

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('OssSponsorshipPage organization search', () => {
  let root: Root;
  let container: HTMLElement;
  let cleanup: () => void;
  let Page: typeof OssSponsorshipPageComponent;
  let AddExistingOrgSection: typeof AddExistingOrgSectionComponentType;
  let SponsorshipsTable: typeof SponsorshipsTableComponentType;

  beforeEach(async () => {
    mockSearchQueryStates.length = 0;
    mockSearchOptionsCalls.length = 0;
    mockListInputs.length = 0;
    mockListQueryOptionArgs.length = 0;
    mockStaleSearchLoading = false;
    mockSponsorships = [];
    mockTotal = null;
    downloadedBlobs = [];
    mockProcessOssCsvCalls = [];
    mockAddExistingOrgCalls = [];
    mockFetchCalls = [];
    mockTimeline.length = 0;
    mockCancelQueries.mockReset();
    mockRemoveQueries.mockReset();
    mockFetchHandler = () => new Response('Not found', { status: 404 });
    mockToast.success.mockReset();
    mockToast.error.mockReset();
    (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
      id: 'viewer-a',
      status: 'authenticated',
      isAdmin: true,
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      mockFetchCalls.push(url);
      return mockFetchHandler(url);
    }) as typeof fetch;
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const DocumentFragment = function DocumentFragment() {
      return document.createDocumentFragment();
    };
    const FakeFileReader = class {
      onload: ((event: { target: { result: string } }) => void) | null = null;
      readAsText(file: { text: string }) {
        this.onload?.({ target: { result: file.text } });
      }
    };
    const previousCreateObjectURL = URL.createObjectURL;
    const previousRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = blob => {
      if (blob instanceof Blob) downloadedBlobs.push(blob);
      return 'blob:test';
    };
    URL.revokeObjectURL = () => {};
    const anchorPrototype = window.HTMLAnchorElement?.prototype;
    const originalAnchorClick = anchorPrototype?.click;
    if (anchorPrototype) anchorPrototype.click = () => {};
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLSelectElement: window.HTMLSelectElement,
      DocumentFragment,
      FileReader: FakeFileReader,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, replacements);
    cleanup = () => {
      globalThis.fetch = previousFetch;
      URL.createObjectURL = previousCreateObjectURL;
      URL.revokeObjectURL = previousRevokeObjectURL;
      if (anchorPrototype && originalAnchorClick) anchorPrototype.click = originalAnchorClick;
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    const { default: OssSponsorshipPage }: { default: typeof OssSponsorshipPageComponent } =
      await import('./page');
    const {
      AddExistingOrgSection: AddExistingOrgSectionComponent,
      SponsorshipsTable: SponsorshipsTableComponent,
    }: {
      AddExistingOrgSection: typeof AddExistingOrgSectionComponentType;
      SponsorshipsTable: typeof SponsorshipsTableComponentType;
    } = await import('./page');
    Page = OssSponsorshipPage;
    AddExistingOrgSection = AddExistingOrgSectionComponent;
    SponsorshipsTable = SponsorshipsTableComponent;
    root = createRoot(container);
  });

  afterEach(() => {
    registerStepUpHandler(null);
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Page)));
  }

  it('neutralizes formula characters and quotes CSV fields in the sponsorships export', async () => {
    mockSponsorships = [
      {
        organizationName: '=1+2,"quoted"\nnext',
        organizationId: 'org_123,456',
        email: '+owner@example.com',
        kiloUserId: '@SUM(A1)',
        hasKiloAccount: true,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: false,
        hasCompletedCodeReview: true,
        hasKiloClawInstance: false,
        lastCodeReviewDate: null,
        tier: 1,
        monthlyCreditsUsd: 500,
        currentBalanceUsd: 250.5,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        organizationName: 'Acme Corp',
        organizationId: 'org_normal',
        email: 'hello@example.com',
        kiloUserId: 'user_normal',
        hasKiloAccount: true,
        hasGitHubIntegration: true,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: true,
        hasCompletedCodeReview: true,
        hasKiloClawInstance: true,
        lastCodeReviewDate: '2026-01-02T00:00:00.000Z',
        tier: 2,
        monthlyCreditsUsd: 100,
        currentBalanceUsd: 75,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockFetchHandler = () =>
      new Response(sponsorshipsCsv(mockSponsorships as Parameters<typeof sponsorshipsCsv>[0]), {
        status: 200,
      });
    render();

    const exportButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Export CSV')
    );
    if (!exportButton) throw new Error('Export CSV button missing');
    await act(async () => {
      exportButton.dispatchEvent(new Event('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(mockFetchCalls).toHaveLength(1);
    expect(downloadedBlobs).toHaveLength(1);
    const csv = await downloadedBlobs[0].text();
    const lines = csv.split('\n');
    expect(lines[0]).toBe(
      'Organization Name,Organization ID,Owner Email,Kilo User ID,Has Kilo Account,GitHub Integration,Code Reviews Enabled,Onboarding Complete,Has Completed Code Review,Has KiloClaw Instance,Last Code Review Date,Tier,Monthly Credits (USD),Current Balance (USD),Created At'
    );
    expect(csv).toContain('"\'=1+2,""quoted""\nnext"');
    expect(csv).toContain('"org_123,456"');
    expect(csv).toContain("'+owner@example.com");
    expect(csv).toContain("'@SUM(A1)");
    expect(csv).toContain(
      'Acme Corp,org_normal,hello@example.com,user_normal,Yes,Yes,Yes,Yes,Yes,Yes,2026-01-02T00:00:00.000Z,Growth,100.00,75.00,2026-01-01T00:00:00.000Z'
    );
  });

  it('retries the CSV export after completing an admin step-up challenge', async () => {
    mockTotal = 1;
    render();
    registerStepUpHandler(async () => true);
    let calls = 0;
    mockFetchHandler = () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: 'MFA_REQUIRED', stepUp: { code: 'MFA_REQUIRED' } }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(sponsorshipsCsv([]), { status: 200 });
    };

    const exportButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Export CSV')
    );
    if (!exportButton) throw new Error('Export CSV button missing');
    await act(async () => {
      exportButton.dispatchEvent(new Event('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(mockFetchCalls).toHaveLength(2);
    expect(downloadedBlobs).toHaveLength(1);
  });

  it('exposes an accessible name on the CSV upload file input', () => {
    render();

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error('CSV file input missing');
    const ariaLabel = fileInput.getAttribute('aria-label')?.trim();
    const labelledBy = fileInput.getAttribute('aria-labelledby');
    const labelledByText = labelledBy
      ? labelledBy
          .split(/\s+/)
          .map(id => container.querySelector(`#${id}`)?.textContent?.trim())
          .filter(Boolean)
          .join(' ')
      : '';
    const labelText = Array.from(container.querySelectorAll('label'))
      .filter(label => label.getAttribute('for') === fileInput.id)
      .map(label => label.textContent?.trim())
      .filter(Boolean)
      .join(' ');
    const accessibleName = ariaLabel || labelledByText || labelText;

    expect(accessibleName).toBeTruthy();
  });

  it('neutralizes formula characters and quotes CSV fields in the skipped-rows export', async () => {
    render();

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error('CSV file input missing');
    const csvText = 'github_url,email,credits,tier\n=SUM(1),bad,"line1\nline2",1';
    Object.defineProperty(fileInput, 'files', {
      value: [{ text: csvText }],
      configurable: true,
    });
    act(() => {
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const downloadButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Download Skipped')
    );
    if (!downloadButton) throw new Error('Download Skipped button missing');
    act(() => {
      downloadButton.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(downloadedBlobs).toHaveLength(1);
    const csv = await downloadedBlobs[0].text();
    expect(csv).toBe(
      'Line Number,Raw Line,Reason\n2,"\'=SUM(1),bad,""line1\nline2"",1",Fields must not contain embedded newlines'
    );
  });

  it('paginates sponsorships and passes debounced search and tier filters to the server', () => {
    jest.useFakeTimers();
    try {
      mockSponsorships = Array.from({ length: 50 }, (_, i) => ({
        organizationName: `Org ${i}`,
        organizationId: `org_${i}`,
        email: `owner${i}@example.com`,
        kiloUserId: `user_${i}`,
        hasKiloAccount: true,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        hasKiloClawInstance: false,
        lastCodeReviewDate: null,
        tier: 2,
        monthlyCreditsUsd: 100,
        currentBalanceUsd: 50,
        createdAt: '2026-01-01T00:00:00.000Z',
      }));
      mockTotal = 120;
      render();

      expect(mockListInputs.at(-1)).toMatchObject({
        limit: 50,
        offset: 0,
        search: undefined,
        tier: undefined,
      });
      expect(container.textContent).toContain('Showing 1–50 of 120');

      const findButton = (label: string) => {
        const button = Array.from(container.querySelectorAll('button')).find(
          candidate => candidate.textContent?.trim() === label
        );
        if (!button) throw new Error(`${label} button missing`);
        return button;
      };

      act(() => {
        findButton('Next').dispatchEvent(new Event('click', { bubbles: true }));
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 50 });
      expect(container.textContent).toContain('Showing 51–100 of 120');

      const tierSelect = Array.from(container.querySelectorAll('select')).find(select =>
        Array.from(select.options).some(option => option.textContent === 'Tier: All')
      );
      if (!tierSelect) throw new Error('Tier filter select missing');
      const allTiersOption = Array.from(tierSelect.options).find(
        option => option.textContent === 'Tier: All'
      );
      const tierOption = Array.from(tierSelect.options).find(
        option => option.textContent === 'Growth'
      );
      if (!allTiersOption || !tierOption) throw new Error('Tier filter option missing');
      act(() => {
        tierOption.selected = true;
        tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 0, tier: 2 });

      // Reverting tier back to 'all' must stay on page 0 instead of restoring page 1.
      act(() => {
        allTiersOption.selected = true;
        tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 0, tier: undefined });

      act(() => {
        tierOption.selected = true;
        tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 0, tier: 2 });

      act(() => {
        findButton('Next').dispatchEvent(new Event('click', { bubbles: true }));
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 50, tier: 2 });

      const searchInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="Search by name, email, or ID..."]'
      );
      if (!searchInput) throw new Error('Sponsorship search input missing');
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!valueSetter) throw new Error('Input value setter missing');
      act(() => {
        valueSetter.call(searchInput, 'acme');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        jest.advanceTimersByTime(299);
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 50, search: undefined });
      act(() => {
        jest.advanceTimersByTime(1);
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 0, search: 'acme', tier: 2 });

      // Clearing search back to empty must stay on page 0 instead of restoring page 1.
      act(() => {
        valueSetter.call(searchInput, '');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 0, search: undefined, tier: 2 });
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends remaining filters and sorting to the server and renders the server result as-is', () => {
    jest.useFakeTimers();
    try {
      mockSponsorships = [
        {
          organizationName: 'Other Org',
          organizationId: 'org_other',
          email: 'other@example.com',
          kiloUserId: 'user_other',
          hasKiloAccount: false,
          hasGitHubIntegration: false,
          hasCodeReviewsEnabled: false,
          isOnboardingComplete: false,
          hasCompletedCodeReview: false,
          hasKiloClawInstance: false,
          lastCodeReviewDate: null,
          tier: 1,
          monthlyCreditsUsd: 0,
          currentBalanceUsd: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ];
      mockTotal = 1;
      render();

      const setSelectValue = (optionText: string) => {
        const option = Array.from(container.querySelectorAll('option')).find(
          candidate => candidate.textContent === optionText
        );
        const select = option?.parentElement;
        if (!option || !select) throw new Error(`${optionText} option missing`);
        act(() => {
          option.selected = true;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        });
      };

      setSelectValue('Has Kilo Account');
      expect(mockListInputs.at(-1)).toMatchObject({ offset: 0, hasKiloAccount: 'yes' });
      setSelectValue('GitHub Connected');
      expect(mockListInputs.at(-1)).toMatchObject({ hasGitHubIntegration: 'yes' });
      setSelectValue('Code Reviews Enabled');
      expect(mockListInputs.at(-1)).toMatchObject({ hasCodeReviewsEnabled: 'yes' });
      setSelectValue('Onboarding Complete');
      expect(mockListInputs.at(-1)).toMatchObject({ isOnboardingComplete: 'yes' });

      const nameHeader = Array.from(container.querySelectorAll('th')).find(header =>
        header.textContent?.includes('Organization Name')
      );
      if (!nameHeader) throw new Error('Organization Name header missing');
      act(() => {
        nameHeader.dispatchEvent(new Event('click', { bubbles: true }));
      });
      expect(mockListInputs.at(-1)).toMatchObject({
        offset: 0,
        sortField: 'organizationName',
        sortDirection: 'asc',
      });
      act(() => {
        nameHeader.dispatchEvent(new Event('click', { bubbles: true }));
      });
      expect(mockListInputs.at(-1)).toMatchObject({
        sortField: 'organizationName',
        sortDirection: 'desc',
      });

      const searchInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="Search by name, email, or ID..."]'
      );
      if (!searchInput) throw new Error('Sponsorship search input missing');
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!valueSetter) throw new Error('Input value setter missing');
      act(() => {
        valueSetter.call(searchInput, '  acme  ');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(mockListInputs.at(-1)).toMatchObject({ search: 'acme', offset: 0 });
      expect(container.textContent).toContain('Other Org');
      expect(container.textContent).not.toContain('No sponsorships match your filters');
      expect(container.textContent).toContain('1 matching');
    } finally {
      jest.useRealTimers();
    }
  });

  it('downloads the streamed export in a single request with the active filters and sort', async () => {
    const exportRows = [
      {
        organizationName: 'Export Org 0',
        organizationId: 'org_export_0',
        email: 'export0@example.com',
        kiloUserId: 'user_export_0',
        hasKiloAccount: true,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        hasKiloClawInstance: false,
        lastCodeReviewDate: null,
        tier: 2,
        monthlyCreditsUsd: 100,
        currentBalanceUsd: 50,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        organizationName: 'Export Org 1',
        organizationId: 'org_export_1',
        email: 'export1@example.com',
        kiloUserId: 'user_export_1',
        hasKiloAccount: false,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        hasKiloClawInstance: false,
        lastCodeReviewDate: null,
        tier: 2,
        monthlyCreditsUsd: null,
        currentBalanceUsd: 0,
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ];
    mockSponsorships = exportRows;
    mockTotal = 2;
    mockFetchHandler = () => new Response(sponsorshipsCsv(exportRows), { status: 200 });
    render();

    const tierSelect = Array.from(container.querySelectorAll('select')).find(select =>
      Array.from(select.options).some(option => option.textContent === 'Tier: All')
    );
    if (!tierSelect) throw new Error('Tier filter select missing');
    const growthOption = Array.from(tierSelect.options).find(
      option => option.textContent === 'Growth'
    );
    if (!growthOption) throw new Error('Growth tier option missing');
    act(() => {
      growthOption.selected = true;
      tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const setSelectValue = (optionText: string) => {
      const option = Array.from(container.querySelectorAll('option')).find(
        candidate => candidate.textContent === optionText
      );
      const select = option?.parentElement;
      if (!option || !select) throw new Error(`${optionText} option missing`);
      act(() => {
        option.selected = true;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    setSelectValue('Has Kilo Account');
    setSelectValue('No GitHub');
    setSelectValue('Code Reviews Enabled');
    setSelectValue('Not Complete');

    const nameHeader = Array.from(container.querySelectorAll('th')).find(header =>
      header.textContent?.includes('Organization Name')
    );
    if (!nameHeader) throw new Error('Organization Name header missing');
    act(() => {
      nameHeader.dispatchEvent(new Event('click', { bubbles: true }));
    });

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="Search by name, email, or ID..."]'
    );
    if (!searchInput) throw new Error('Sponsorship search input missing');
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!valueSetter) throw new Error('Input value setter missing');
    jest.useFakeTimers();
    try {
      act(() => {
        valueSetter.call(searchInput, '  acme  ');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        jest.advanceTimersByTime(300);
      });
    } finally {
      jest.useRealTimers();
    }

    const exportButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Export CSV')
    );
    if (!exportButton) throw new Error('Export CSV button missing');
    await act(async () => {
      exportButton.dispatchEvent(new Event('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(mockFetchCalls).toHaveLength(1);
    const url = new URL(mockFetchCalls[0], 'https://example.test');
    expect(url.pathname).toBe('/admin/api/oss-sponsorships/export');
    expect(url.searchParams.get('search')).toBe('acme');
    expect(url.searchParams.get('tier')).toBe('2');
    expect(url.searchParams.get('hasKiloAccount')).toBe('yes');
    expect(url.searchParams.get('hasGitHubIntegration')).toBe('no');
    expect(url.searchParams.get('hasCodeReviewsEnabled')).toBe('yes');
    expect(url.searchParams.get('isOnboardingComplete')).toBe('no');
    expect(url.searchParams.get('sortField')).toBe('organizationName');
    expect(url.searchParams.get('sortDirection')).toBe('asc');
    expect(mockListInputs.some(input => input.limit === 200)).toBe(false);
    expect(downloadedBlobs).toHaveLength(1);
    const csv = await downloadedBlobs[0].text();
    expect(csv).toBe(sponsorshipsCsv(exportRows));
    expect(mockToast.success).toHaveBeenCalledWith('Exported 2 sponsorships');
    expect(exportButton.hasAttribute('disabled')).toBe(false);
  });

  it('serializes search and boolean filters for the streamed export and omits default filters', async () => {
    const exportRow = {
      organizationName: 'Filter Org',
      organizationId: 'org_filter',
      email: 'filter@example.com',
      kiloUserId: 'user_filter',
      hasKiloAccount: true,
      hasGitHubIntegration: false,
      hasCodeReviewsEnabled: true,
      isOnboardingComplete: false,
      hasCompletedCodeReview: false,
      hasKiloClawInstance: false,
      lastCodeReviewDate: null,
      tier: 2,
      monthlyCreditsUsd: 100,
      currentBalanceUsd: 50,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    mockSponsorships = [exportRow];
    mockTotal = 1;
    mockFetchHandler = () => new Response(sponsorshipsCsv([exportRow]), { status: 200 });
    render();

    const originalCreateObjectURL = URL.createObjectURL;
    let signalBlob: (() => void) | undefined;
    URL.createObjectURL = blob => {
      originalCreateObjectURL(blob);
      signalBlob?.();
      return 'blob:test';
    };
    const clickExportAndWait = async (button: Element) => {
      const blobCreated = new Promise<void>(resolve => {
        signalBlob = resolve;
      });
      try {
        await act(async () => {
          button.dispatchEvent(new Event('click', { bubbles: true }));
        });
        await act(async () => {
          await blobCreated;
        });
      } finally {
        signalBlob = undefined;
      }
    };
    const findExportButton = () => {
      const button = Array.from(container.querySelectorAll('button')).find(candidate =>
        candidate.textContent?.includes('Export CSV')
      );
      if (!button) throw new Error('Export CSV button missing');
      return button;
    };

    await clickExportAndWait(findExportButton());

    expect(mockFetchCalls).toHaveLength(1);
    const defaultUrl = new URL(mockFetchCalls[0], 'https://example.test');
    expect(defaultUrl.pathname).toBe('/admin/api/oss-sponsorships/export');
    for (const param of [
      'search',
      'tier',
      'hasKiloAccount',
      'hasGitHubIntegration',
      'hasCodeReviewsEnabled',
      'isOnboardingComplete',
    ]) {
      expect(defaultUrl.searchParams.has(param)).toBe(false);
    }
    expect(defaultUrl.searchParams.get('sortField')).toBe('createdAt');
    expect(defaultUrl.searchParams.get('sortDirection')).toBe('desc');

    mockFetchCalls.length = 0;
    downloadedBlobs = [];
    mockToast.success.mockReset();

    const setSelectValue = (optionText: string) => {
      const option = Array.from(container.querySelectorAll('option')).find(
        candidate => candidate.textContent === optionText
      );
      const select = option?.parentElement;
      if (!option || !select) throw new Error(`${optionText} option missing`);
      act(() => {
        option.selected = true;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    setSelectValue('Has Kilo Account');
    setSelectValue('No GitHub');
    setSelectValue('Code Reviews Enabled');
    setSelectValue('Not Complete');

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="Search by name, email, or ID..."]'
    );
    if (!searchInput) throw new Error('Sponsorship search input missing');
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!valueSetter) throw new Error('Input value setter missing');

    jest.useFakeTimers();
    try {
      act(() => {
        valueSetter.call(searchInput, '  acme  ');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        jest.advanceTimersByTime(300);
      });
    } finally {
      jest.useRealTimers();
    }

    await clickExportAndWait(findExportButton());

    expect(mockFetchCalls).toHaveLength(1);
    const activeUrl = new URL(mockFetchCalls[0], 'https://example.test');
    expect(activeUrl.pathname).toBe('/admin/api/oss-sponsorships/export');
    expect(activeUrl.searchParams.get('search')).toBe('acme');
    expect(activeUrl.searchParams.get('hasKiloAccount')).toBe('yes');
    expect(activeUrl.searchParams.get('hasGitHubIntegration')).toBe('no');
    expect(activeUrl.searchParams.get('hasCodeReviewsEnabled')).toBe('yes');
    expect(activeUrl.searchParams.get('isOnboardingComplete')).toBe('no');
    expect(activeUrl.searchParams.get('tier')).toBeNull();
    expect(activeUrl.searchParams.get('sortField')).toBe('createdAt');
    expect(activeUrl.searchParams.get('sortDirection')).toBe('desc');
    expect(Array.from(activeUrl.searchParams.keys()).sort()).toEqual([
      'hasCodeReviewsEnabled',
      'hasGitHubIntegration',
      'hasKiloAccount',
      'isOnboardingComplete',
      'search',
      'sortDirection',
      'sortField',
    ]);
  });

  it('surfaces export error responses without downloading and resets the export state', async () => {
    mockSponsorships = [
      {
        organizationName: 'Export Error Org',
        organizationId: 'org_export_error',
        email: 'error@example.com',
        kiloUserId: null,
        hasKiloAccount: false,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        hasKiloClawInstance: false,
        lastCodeReviewDate: null,
        tier: 1,
        monthlyCreditsUsd: null,
        currentBalanceUsd: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockTotal = 1;
    mockFetchHandler = () =>
      new Response(JSON.stringify({ error: 'Export failed upstream' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    render();

    const exportButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Export CSV')
    );
    if (!exportButton) throw new Error('Export CSV button missing');
    await act(async () => {
      exportButton.dispatchEvent(new Event('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(downloadedBlobs).toHaveLength(0);
    expect(mockToast.error).toHaveBeenCalledWith('Export failed upstream');
    expect(exportButton.hasAttribute('disabled')).toBe(false);
  });

  it('uses a generic export error message when the response body is not JSON', async () => {
    mockSponsorships = [
      {
        organizationName: 'Export Error Org',
        organizationId: 'org_export_error',
        email: 'error@example.com',
        kiloUserId: null,
        hasKiloAccount: false,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        hasKiloClawInstance: false,
        lastCodeReviewDate: null,
        tier: 1,
        monthlyCreditsUsd: null,
        currentBalanceUsd: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockTotal = 1;
    mockFetchHandler = () => new Response('unavailable', { status: 503 });
    render();

    const exportButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Export CSV')
    );
    if (!exportButton) throw new Error('Export CSV button missing');
    await act(async () => {
      exportButton.dispatchEvent(new Event('click', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(downloadedBlobs).toHaveLength(0);
    expect(mockToast.error).toHaveBeenCalledWith('Failed to export CSV (503)');
    expect(exportButton.hasAttribute('disabled')).toBe(false);
  });

  it('debounces organization search until input settles and hides stale results', () => {
    jest.useFakeTimers();
    try {
      render();

      const input = container.querySelector<HTMLInputElement>(
        'input[placeholder="Search by organization name or ID..."]'
      );
      if (!input) throw new Error('Organization search input missing');
      const setValue = (value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (!setter) throw new Error('Input value setter missing');
        act(() => {
          setter.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };

      setValue('ac');
      setValue('acme');

      expect(mockSearchQueryStates.some(state => state.enabled)).toBe(false);
      expect(container.textContent).toContain('Searching...');
      expect(container.textContent).not.toContain('No organizations found matching');
      expect(container.textContent).not.toContain('Acme Corp');

      act(() => {
        jest.advanceTimersByTime(299);
      });
      expect(mockSearchQueryStates.some(state => state.enabled)).toBe(false);

      act(() => {
        jest.advanceTimersByTime(1);
      });
      expect(mockSearchOptionsCalls.at(-1)?.query).toBe('acme');
      expect(mockSearchQueryStates.at(-1)).toEqual({ enabled: true, query: 'acme' });
      expect(container.textContent).toContain('Acme Corp');
      expect(container.textContent).toContain('Add to OSS');

      // Clearing below the minimum length while the previous query is still
      // loading must hide both the stale rows and the Searching indicator.
      mockStaleSearchLoading = true;
      setValue('a');
      expect(mockSearchQueryStates.at(-1)).toEqual({ enabled: false, query: 'acme' });
      expect(container.textContent).not.toContain('No organizations found matching');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).not.toContain('Searching...');
      expect(container.textContent).toContain('Type at least 2 characters to search');

      // A new debouncing query hides the previous query's results even while
      // they are still returned as stale data.
      setValue('acm');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).toContain('Searching...');

      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(mockSearchOptionsCalls.at(-1)?.query).toBe('acm');
      expect(container.textContent).toContain('No organizations found matching "acm"');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).not.toContain('Organization Name');

      setValue('   ');
      expect(mockSearchQueryStates.at(-1)?.enabled).toBe(false);
      expect(container.textContent).not.toContain('No organizations found matching');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).not.toContain('Searching...');
      expect(container.textContent).not.toContain('Type at least 2 characters to search');
    } finally {
      jest.useRealTimers();
    }
  });

  it('submits zero credits for Seed-tier manual entries even after selecting another tier', () => {
    render();

    const setInputValue = (selector: string, value: string) => {
      const input = container.querySelector<HTMLInputElement>(selector);
      if (!input) throw new Error(`${selector} input missing`);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    setInputValue('#manual-credits', '250');
    const tierSelect = container.querySelector<HTMLSelectElement>('#manual-tier');
    if (!tierSelect) throw new Error('Manual tier select missing');
    const seedOption = Array.from(tierSelect.options).find(option => option.value === '3');
    if (!seedOption) throw new Error('Seed tier option missing');
    act(() => {
      seedOption.selected = true;
      tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(container.querySelector('#manual-credits')).toBeNull();

    setInputValue('#manual-github-url', 'github.com/acme/repo');
    setInputValue('#manual-email', 'owner@example.com');

    const form = container.querySelector('form');
    if (!form) throw new Error('Manual entry form missing');
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(mockProcessOssCsvCalls).toHaveLength(1);
    expect(mockProcessOssCsvCalls[0]).toEqual([
      {
        githubUrl: 'https://github.com/acme/repo',
        email: 'owner@example.com',
        creditsDollars: 0,
        tier: 3,
      },
    ]);
  });

  it('submits Seed-tier manual entries after a negative credit value on another tier', () => {
    render();

    const setInputValue = (selector: string, value: string) => {
      const input = container.querySelector<HTMLInputElement>(selector);
      if (!input) throw new Error(`${selector} input missing`);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    setInputValue('#manual-credits', '-5');
    const tierSelect = container.querySelector<HTMLSelectElement>('#manual-tier');
    if (!tierSelect) throw new Error('Manual tier select missing');
    const seedOption = Array.from(tierSelect.options).find(option => option.value === '3');
    if (!seedOption) throw new Error('Seed tier option missing');
    act(() => {
      seedOption.selected = true;
      tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    setInputValue('#manual-github-url', 'github.com/acme/repo');
    setInputValue('#manual-email', 'owner@example.com');

    const form = container.querySelector('form');
    if (!form) throw new Error('Manual entry form missing');
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(mockProcessOssCsvCalls).toHaveLength(1);
    expect(mockProcessOssCsvCalls[0]).toEqual([
      {
        githubUrl: 'https://github.com/acme/repo',
        email: 'owner@example.com',
        creditsDollars: 0,
        tier: 3,
      },
    ]);
  });

  function dispatchPeerSignOut() {
    const win = (
      globalThis as unknown as {
        window: { Event: typeof Event; dispatchEvent: (event: Event) => boolean };
      }
    ).window;
    const event = new win.Event('storage');
    Object.assign(event, {
      key: 'nextauth.message',
      newValue: peerSignOutNotice,
      storageArea: null,
    });
    win.dispatchEvent(event);
  }

  it.each([
    [
      'a signed-out viewer',
      { id: 'viewer-a', status: 'unauthenticated', isAdmin: true },
      'Session ended',
    ],
    [
      'a non-admin viewer',
      { id: 'viewer-a', status: 'authenticated', isAdmin: false },
      'Admin access required',
    ],
    ['a pending viewer', { status: 'loading' }, 'Checking session'],
  ])('does not render sponsorship data for %s', (_label, viewer, expectedTitle) => {
    mockSponsorships = [
      {
        organizationName: 'Private Org',
        organizationId: 'org_private',
        email: 'private@example.com',
        kiloUserId: 'user_private',
        hasKiloAccount: true,
        hasGitHubIntegration: true,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: true,
        hasCompletedCodeReview: true,
        hasKiloClawInstance: true,
        lastCodeReviewDate: null,
        tier: 1,
        monthlyCreditsUsd: 500,
        currentBalanceUsd: 250,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockTotal = 1;
    (useBrowserViewer as unknown as jest.Mock).mockReturnValue(viewer);
    render();

    expect(container.textContent).not.toContain('Private Org');
    expect(container.textContent).toContain(expectedTitle);
  });

  it('keeps sponsorship and search queries disabled while the viewer is inactive', () => {
    act(() => {
      root.render(
        createElement(
          React.Fragment,
          null,
          createElement(AddExistingOrgSection, {
            viewerActive: false,
            viewerKey: 'viewer-a',
            viewerEpoch: 0,
            isViewerCurrent: () => false,
          }),
          createElement(SponsorshipsTable, {
            viewerActive: false,
            viewerKey: 'viewer-a',
            viewerEpoch: 0,
            isViewerCurrent: () => false,
          })
        )
      );
    });

    expect(mockListQueryOptionArgs).toHaveLength(1);
    expect(mockListQueryOptionArgs[0]).toMatchObject({ enabled: false });
    expect(mockSearchQueryStates).toHaveLength(1);
    expect(mockSearchQueryStates[0]?.enabled).toBe(false);
  });

  it('clears stale viewer queries before enabling the resolved viewer queries', () => {
    (useBrowserViewer as unknown as jest.Mock).mockReturnValue({ status: 'loading' });
    render();
    expect(mockListQueryOptionArgs).toHaveLength(0);
    expect(mockSearchQueryStates).toHaveLength(0);

    mockTimeline.length = 0;
    (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
      id: 'viewer-a',
      status: 'authenticated',
      isAdmin: true,
    });
    render();

    const enabledListIndex = mockTimeline.indexOf('list:true');
    expect(enabledListIndex).toBeGreaterThanOrEqual(0);
    expect(mockTimeline.lastIndexOf('cancel')).toBeGreaterThanOrEqual(0);
    expect(mockTimeline.lastIndexOf('remove')).toBeGreaterThanOrEqual(0);
    expect(mockTimeline.lastIndexOf('cancel')).toBeLessThan(enabledListIndex);
    expect(mockTimeline.lastIndexOf('remove')).toBeLessThan(enabledListIndex);
  });

  it('clears the previous viewer queries before enabling the next viewer queries', () => {
    render();
    mockTimeline.length = 0;
    mockCancelQueries.mockClear();
    mockRemoveQueries.mockClear();

    (useBrowserViewer as unknown as jest.Mock).mockReturnValue({
      id: 'viewer-b',
      status: 'authenticated',
      isAdmin: true,
    });
    render();

    const enabledListIndex = mockTimeline.indexOf('list:true');
    expect(enabledListIndex).toBeGreaterThanOrEqual(0);
    expect(mockTimeline.lastIndexOf('cancel')).toBeGreaterThanOrEqual(0);
    expect(mockTimeline.lastIndexOf('remove')).toBeGreaterThanOrEqual(0);
    expect(mockTimeline.lastIndexOf('cancel')).toBeLessThan(enabledListIndex);
    expect(mockTimeline.lastIndexOf('remove')).toBeLessThan(enabledListIndex);
    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['oss-list'] });
    expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['oss-list'] });
  });

  it('keeps the session-ended card after a peer sign-out clears the resolved viewer', () => {
    render();
    act(() => {
      dispatchPeerSignOut();
    });
    expect(container.textContent).toContain('Session ended');

    (useBrowserViewer as unknown as jest.Mock).mockReturnValue({ status: 'loading' });
    act(() => {
      root.render(createElement(Page));
    });

    expect(container.textContent).toContain('Session ended');
    expect(container.textContent).not.toContain('Checking session');
  });

  it('hides sponsorship rows and cancels cached queries on a peer-tab sign-out', () => {
    mockSponsorships = [
      {
        organizationName: 'Private Org',
        organizationId: 'org_private',
        email: 'private@example.com',
        kiloUserId: 'user_private',
        hasKiloAccount: true,
        hasGitHubIntegration: true,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: true,
        hasCompletedCodeReview: true,
        hasKiloClawInstance: true,
        lastCodeReviewDate: null,
        tier: 1,
        monthlyCreditsUsd: 500,
        currentBalanceUsd: 250,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockTotal = 1;
    render();
    expect(container.textContent).toContain('Private Org');

    act(() => {
      dispatchPeerSignOut();
    });

    expect(container.textContent).not.toContain('Private Org');
    expect(container.textContent).toContain('Session ended');
    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['oss-list'] });
    expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['oss-list'] });
    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: ['oss-search'] });
    expect(mockRemoveQueries).toHaveBeenCalledWith({ queryKey: ['oss-search'] });
  });

  it('does not download an export that resolves after a peer-tab sign-out', async () => {
    mockSponsorships = [
      {
        organizationName: 'Private Org',
        organizationId: 'org_private',
        email: 'private@example.com',
        kiloUserId: 'user_private',
        hasKiloAccount: true,
        hasGitHubIntegration: true,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: true,
        hasCompletedCodeReview: true,
        hasKiloClawInstance: true,
        lastCodeReviewDate: null,
        tier: 1,
        monthlyCreditsUsd: 500,
        currentBalanceUsd: 250,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    mockTotal = 1;
    const exportResponse = Promise.withResolvers<Response>();
    mockFetchHandler = () => exportResponse.promise;
    render();

    const exportButton = Array.from(container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Export CSV')
    );
    if (!exportButton) throw new Error('Export CSV button missing');
    act(() => {
      exportButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    act(() => {
      dispatchPeerSignOut();
    });
    await act(async () => {
      exportResponse.resolve(
        new Response(sponsorshipsCsv(mockSponsorships as Parameters<typeof sponsorshipsCsv>[0]), {
          status: 200,
        })
      );
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(downloadedBlobs).toHaveLength(0);
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('submits zero credits and no initial grant for Seed-tier existing organizations', () => {
    jest.useFakeTimers();
    try {
      render();

      const searchInput = container.querySelector<HTMLInputElement>(
        'input[placeholder="Search by organization name or ID..."]'
      );
      if (!searchInput) throw new Error('Organization search input missing');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      act(() => {
        setter.call(searchInput, 'acme');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      act(() => {
        jest.advanceTimersByTime(300);
      });

      const addButton = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent?.trim() === 'Add to OSS'
      );
      if (!addButton) throw new Error('Add to OSS button missing');
      act(() => {
        addButton.dispatchEvent(new Event('click', { bubbles: true }));
      });

      const tierSelect = container.querySelector<HTMLSelectElement>('#tier');
      if (!tierSelect) throw new Error('Existing org tier select missing');
      const seedOption = Array.from(tierSelect.options).find(option => option.value === '3');
      if (!seedOption) throw new Error('Seed tier option missing');
      act(() => {
        seedOption.selected = true;
        tierSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(container.querySelector('#monthlyTopUp')).toBeNull();
      expect(container.querySelector('#addInitialGrant')).toBeNull();

      const confirmButton = Array.from(container.querySelectorAll('button')).find(
        button => button.textContent?.trim() === 'Add to OSS Program'
      );
      if (!confirmButton) throw new Error('Add to OSS Program button missing');
      act(() => {
        confirmButton.dispatchEvent(new Event('click', { bubbles: true }));
      });

      expect(mockAddExistingOrgCalls).toHaveLength(1);
      expect(mockAddExistingOrgCalls[0]).toEqual({
        organizationId: 'org_1234567890',
        tier: 3,
        monthlyTopUpDollars: 0,
        addInitialGrant: false,
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
