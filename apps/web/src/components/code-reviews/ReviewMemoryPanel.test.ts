import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import type { ReviewMemoryPanel as ReviewMemoryPanelComponent } from './ReviewMemoryPanel';

const proposalId = '00000000-0000-4000-8000-000000000001';
const proposalRevision = 'a'.repeat(64);
const proposal = {
  id: proposalId,
  platform: 'github' as const,
  repo_full_name: 'acme/widgets',
  status: 'open' as const,
  title: 'Prefer immutable data structures',
  rationale: 'Immutable values remove shared mutation hazards.',
  proposed_markdown: '- Prefer immutable data structures for shared state.',
  evidence: [{ excerpt: 'Avoid mutating shared state.', prNumber: 10 }],
  positive_count: 0,
  negative_count: 1,
  neutral_count: 0,
  change_request_url: null,
  proposalRevision,
  created_at: '2026-12-15T00:00:00.000Z',
  updated_at: '2026-12-15T00:00:00.000Z',
};

const mockSummaryQuery: {
  data:
    | {
        enabled: boolean;
        repositories: { repoFullName: string; feedbackCount: number }[];
        openProposalCount: number;
        guidancePreviewEnabled: boolean;
      }
    | undefined;
  isLoading: boolean;
} = {
  data: undefined,
  isLoading: false,
};
const mockProposalsQuery: { data: (typeof proposal)[] } = { data: [] };
const mockApproveInputs: unknown[] = [];
const mockPreviewResponse = {
  status: 'updated' as const,
  proposalId,
  proposalUpdatedAt: proposal.updated_at,
  proposalRevision,
  reviewMdEnabled: true,
  integrationSummary: 'Integrated the guidance.',
  existingReviewMd: '# Review guidance',
  updatedReviewMd: '# Review guidance\n- Prefer immutable data structures for shared state.',
  baseCommitSha: 'b'.repeat(40),
  reviewMdBlobSha: 'c'.repeat(40),
  diff: { lines: [{ type: 'add' as const, text: '- Rule' }], added: 1, removed: 0 },
  truncated: false,
  effectiveChars: 60,
  droppedImports: [],
  warnings: [],
  previewToken: 'signed-token',
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { kind?: string }) =>
    options?.kind === 'summary' ? mockSummaryQuery : mockProposalsQuery,
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
  useMutation: (options: { kind?: string; onSuccess?: (data: unknown) => void }) => ({
    isPending: false,
    mutate: (variables: unknown) => {
      if (options?.kind === 'approve') mockApproveInputs.push(variables);
      if (options?.kind === 'preview') options.onSuccess?.(mockPreviewResponse);
    },
  }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    reviewMemory: {
      getDashboardSummary: {
        queryOptions: () => ({ kind: 'summary' }),
        queryKey: () => ['review-memory-summary'],
      },
      listProposals: {
        queryOptions: () => ({ kind: 'proposals' }),
        queryKey: () => ['review-memory-proposals'],
      },
      setEnabled: { mutationOptions: (options = {}) => ({ ...options, kind: 'setEnabled' }) },
      triggerAnalysis: {
        mutationOptions: (options = {}) => ({ ...options, kind: 'triggerAnalysis' }),
      },
      updateProposal: { mutationOptions: (options = {}) => ({ ...options, kind: 'update' }) },
      rejectProposal: { mutationOptions: (options = {}) => ({ ...options, kind: 'reject' }) },
      recordProposalViewed: {
        mutationOptions: () => ({ kind: 'recordProposalViewed' }),
      },
      previewGuidance: { mutationOptions: (options = {}) => ({ ...options, kind: 'preview' }) },
      approveAndOpenChangeRequest: {
        mutationOptions: (options = {}) => ({ ...options, kind: 'approve' }),
      },
    },
    personalReviewAgent: { getReviewConfig: { queryKey: () => ['review-config'] } },
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), info: jest.fn(), error: jest.fn() } }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => createElement('div', null, children),
  SelectTrigger: ({ children }: { children: React.ReactNode }) =>
    createElement('button', { type: 'button' }, children),
  SelectValue: ({ children }: { children: React.ReactNode }) =>
    createElement('span', null, children),
  SelectContent: ({ children }: { children: React.ReactNode }) =>
    createElement('div', null, children),
  SelectItem: (props: ComponentProps<'div'>) => createElement('div', props),
}));
jest.mock('@/components/ui/switch', () => ({
  Switch: (props: { checked?: boolean; 'aria-label'?: string }) =>
    createElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': props.checked,
      'aria-label': props['aria-label'],
    }),
}));

describe('ReviewMemoryPanel guidance preview feature flag', () => {
  let container: HTMLElement;
  let root: Root;
  let cleanup: () => void;
  let Panel: typeof ReviewMemoryPanelComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockApproveInputs.length = 0;
    mockProposalsQuery.data = [proposal];
    mockSummaryQuery.data = {
      enabled: true,
      repositories: [{ repoFullName: 'acme/widgets', feedbackCount: 1 }],
      openProposalCount: 1,
      guidancePreviewEnabled: false,
    };
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    document.oninput = null;
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLTextAreaElement: window.HTMLTextAreaElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot } = await import('react-dom/client');
    ({ ReviewMemoryPanel: Panel } = await import('./ReviewMemoryPanel'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Panel, { platform: 'github' })));
  }

  function button(label: string) {
    return Array.from(container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes(label)
    );
  }

  it('hides the preview UI and opens the PR without a preview when the flag is off', () => {
    render();

    expect(container.textContent).toContain('Proposal details');
    expect(container.textContent).not.toContain('Integrated REVIEW.md preview');
    expect(button('Preview REVIEW.md diff')).toBeUndefined();
    const openButton = button('Open REVIEW.md PR');
    expect(openButton).toBeDefined();
    expect(openButton?.disabled).toBe(false);

    act(() => openButton?.click());

    expect(mockApproveInputs).toEqual([{ platform: 'github', proposalId }]);
  });

  it('disables Open while textarea edits are unsaved when the flag is off', () => {
    render();
    const openButton = button('Open REVIEW.md PR');
    expect(openButton?.disabled).toBe(false);

    const input = container.querySelector<HTMLTextAreaElement>('#review-memory-title');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (!input || !setter) throw new Error('Title textarea missing');
    act(() => {
      setter.call(input, 'Edited but not saved');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(button('Open REVIEW.md PR')?.disabled).toBe(true);
    act(() => button('Open REVIEW.md PR')?.click());
    expect(mockApproveInputs).toEqual([]);
  });

  it('shows the preview UI and sends the signed preview when the flag is on', () => {
    if (mockSummaryQuery.data) {
      mockSummaryQuery.data = { ...mockSummaryQuery.data, guidancePreviewEnabled: true };
    }
    render();

    expect(container.textContent).toContain('Integrated REVIEW.md preview');
    const previewButton = button('Preview REVIEW.md diff');
    expect(previewButton).toBeDefined();
    const openButton = button('Open REVIEW.md PR');
    expect(openButton?.disabled).toBe(true);

    act(() => previewButton?.click());
    expect(openButton?.disabled).toBe(false);

    act(() => openButton?.click());

    expect(mockApproveInputs).toEqual([
      {
        platform: 'github',
        proposalId,
        preview: {
          token: 'signed-token',
          content: mockPreviewResponse.updatedReviewMd,
        },
      },
    ]);
  });
});
