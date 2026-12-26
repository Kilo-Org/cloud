import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { CodeReviewJobsCard as CodeReviewJobsCardComponent } from './CodeReviewJobsCard';
import { GitLabReviewCredentialRejectedError } from '@/lib/code-reviews/errors';

type Platform = ComponentProps<typeof CodeReviewJobsCardComponent>['platform'];

type Review = {
  id: string;
  platform: Platform;
  status: string;
  terminal_reason: string | null;
  error_message: string | null;
  pr_title: string;
  pr_url: string;
  repo_full_name: string;
  pr_number: number;
  pr_author: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
};

type ListState = {
  isLoading: boolean;
  data:
    | {
        success: true;
        reviews: Review[];
        total: number;
        hasMore: boolean;
      }
    | undefined;
};

const REVIEW: Review = {
  id: 'review-1',
  platform: 'bitbucket',
  status: 'completed',
  terminal_reason: null,
  error_message: null,
  pr_title: 'Existing Bitbucket review',
  pr_url: 'https://bitbucket.org/workspace/repo/pull-requests/1',
  repo_full_name: 'workspace/repo',
  pr_number: 1,
  pr_author: 'reviewer',
  created_at: '2026-01-01T00:00:00.000Z',
  started_at: '2026-01-01T00:01:00.000Z',
  completed_at: '2026-01-01T00:02:00.000Z',
};

const mockListState: ListState = { isLoading: false, data: undefined };
const mockInvalidateQueries = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockQueryClient = {
  invalidateQueries: (...args: unknown[]) => mockInvalidateQueries(...args),
};
const mockStreamState: { onComplete?: () => void } = {};

const mockTrpc = {
  codeReviews: {
    listForOrganization: {
      queryOptions: (input: unknown) => ({
        queryKey: ['codeReviews.listForOrganization', input],
        __query: 'list',
      }),
      queryKey: (input: unknown) => ['codeReviews.listForOrganization', input],
    },
    listForUser: {
      queryOptions: (input: unknown) => ({
        queryKey: ['codeReviews.listForUser', input],
        __query: 'list',
      }),
      queryKey: (input: unknown) => ['codeReviews.listForUser', input],
    },
    retrigger: { mutationOptions: () => ({}) },
    cancel: { mutationOptions: () => ({}) },
  },
  organizations: {
    reviewAgent: {
      createManualReviewJob: { mutationOptions: () => ({}) },
    },
  },
  personalReviewAgent: {
    createManualReviewJob: { mutationOptions: () => ({}) },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __query?: string }) => {
    if (options.__query !== 'list') throw new Error('Unexpected query');
    return {
      data: mockListState.data,
      isLoading: mockListState.isLoading,
      isFetching: false,
    };
  },
  useMutation: () => ({
    isPending: false,
    mutate: jest.fn(),
  }),
  useQueryClient: () => mockQueryClient,
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: ComponentProps<'a'>) => createElement('a', props),
}));

jest.mock('@/components/cloud-agent/hooks/useOrganizationModels', () => ({
  useOrganizationModels: () => ({
    modelOptions: [{ id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', variants: [] }],
    isLoadingModels: false,
    defaultModel: undefined,
  }),
}));

jest.mock('posthog-js/react', () => ({ useFeatureFlagEnabled: () => false }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

jest.mock('./CodeReviewStreamView', () => ({
  CodeReviewStreamView: ({ onComplete }: { reviewId: string; onComplete: () => void }) => {
    mockStreamState.onComplete = onComplete;
    return createElement('button', {
      type: 'button',
      'data-testid': 'stream-complete',
      onClick: onComplete,
    });
  },
}));
jest.mock('./CouncilSpecialistPicker', () => ({ CouncilSpecialistPicker: () => null }));

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: () => createElement('div', { 'data-testid': 'model-combobox' }),
}));

jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardDescription: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CardContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    type,
    disabled,
    variant: _variant,
    size: _size,
    asChild: _asChild,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) =>
    createElement('button', { ...props, type: type ?? 'button', onClick, disabled }, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: ComponentProps<'input'>) => createElement('input', props),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: ComponentProps<'label'>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: ComponentProps<'textarea'>) => createElement('textarea', props),
}));

jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  AlertTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  AlertDescription: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement('div', { role: 'dialog' }, children) : null,
  DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SelectContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SelectItem: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SelectTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('button', { type: 'button' }, children),
  SelectValue: () => null,
}));

jest.mock('@/components/ui/switch', () => ({
  Switch: (props: ComponentProps<'button'>) => createElement('button', props),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & {
      location: { protocol: string };
    }
  ) => { window: typeof globalThis; document: Document };
};

type InstalledDom = {
  container: HTMLElement;
  window: typeof globalThis;
  cleanup: () => void;
};

function installDom(): InstalledDom {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: { protocol: 'https:' } }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');

  const requestAnimationFrame = (callback: FrameRequestCallback) =>
    setTimeout(() => callback(0), 0) as unknown as number;
  const cancelAnimationFrame = (handle: number) => clearTimeout(handle);
  window.requestAnimationFrame = requestAnimationFrame;
  window.cancelAnimationFrame = cancelAnimationFrame;

  const globals: Record<string, unknown> = {
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame,
    cancelAnimationFrame,
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  return {
    container,
    window,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

async function flush(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
  }
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(button =>
    button.textContent?.includes(label)
  );
}

describe('CodeReviewJobsCard', () => {
  let dom: InstalledDom;
  let root: Root | undefined;
  let createRoot: typeof createReactRoot;
  let Component: typeof CodeReviewJobsCardComponent;

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockStreamState.onComplete = undefined;
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ CodeReviewJobsCard: Component } = await import('./CodeReviewJobsCard'));
  });

  afterEach(async () => {
    try {
      if (root) {
        const mounted = root;
        root = undefined;
        await act(async () => {
          mounted.unmount();
        });
      }
    } finally {
      try {
        dom.cleanup();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  async function render(platform: Platform, state: ListState, organizationId?: string) {
    mockListState.isLoading = state.isLoading;
    mockListState.data = state.data;
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(createElement(Component, { platform, organizationId }));
    });
    await flush();
  }

  const loadingState: ListState = { isLoading: true, data: undefined };
  const emptyState: ListState = {
    isLoading: false,
    data: { success: true, reviews: [], total: 0, hasMore: false },
  };
  const populatedState: ListState = {
    isLoading: false,
    data: {
      success: true,
      reviews: [{ ...REVIEW, platform: 'bitbucket' }],
      total: 1,
      hasMore: false,
    },
  };

  it.each([
    ['loading', loadingState],
    ['empty', emptyState],
    ['populated', populatedState],
  ] as const)(
    'hides New job and the manual job dialog on Bitbucket in the %s state',
    async (_label, state) => {
      await render('bitbucket', state);

      expect(findButton(dom.container, 'New job')).toBeUndefined();
      expect(dom.container.querySelector('[role="dialog"]')).toBeNull();
      expect(dom.container.textContent).not.toContain('Start Code Reviewer job');

      if (state === populatedState) {
        expect(dom.container.textContent).toContain('Existing Bitbucket review');
      }
    }
  );

  it('renders plain text when a persisted review URL is not a safe HTTP(S) URL', async () => {
    await render('bitbucket', {
      isLoading: false,
      data: {
        success: true,
        reviews: [
          {
            ...REVIEW,
            pr_url: 'javascript:alert(1)',
          },
        ],
        total: 1,
        hasMore: false,
      },
    });

    const links = Array.from(dom.container.querySelectorAll('a'));
    expect(links.some(link => link.getAttribute('href')?.includes('javascript:'))).toBe(false);
    expect(links.some(link => link.textContent?.includes('workspace/repo'))).toBe(false);
    expect(links.some(link => link.textContent?.includes('#1'))).toBe(false);
    expect(dom.container.textContent).toContain('workspace/repo');
    expect(dom.container.textContent).toContain('#1');
  });

  it('renders authored recovery copy instead of raw diagnostics for workspace and repository failures', async () => {
    const reasons = [
      'workspace_setup_failed',
      'repository_clone_failed',
      'repository_auth_failed',
      'repository_checkout_failed',
    ];
    await render('github', {
      isLoading: false,
      data: {
        success: true,
        reviews: reasons.map((reason, index) => ({
          ...REVIEW,
          id: `review-${index}`,
          platform: 'github',
          status: 'failed',
          terminal_reason: reason,
          error_message: `raw diagnostic for ${reason}`,
          pr_title: `Failed review ${index}`,
        })),
        total: reasons.length,
        hasMore: false,
      },
    });

    for (const reason of reasons) {
      expect(dom.container.textContent).not.toContain(`raw diagnostic for ${reason}`);
    }
    expect(dom.container.textContent).toContain('Repository access denied');
    expect(dom.container.textContent).toContain(
      'Kilo could not authenticate to the repository. Check the repository integration permissions'
    );
    expect(dom.container.textContent).toContain('Workspace setup failed');
  });

  it('shows the projected IP allow-list diagnostic instead of repository-auth advice', async () => {
    const message =
      "GitHub refused the repository operation because the organization has an IP allow list and this container's address is not on it. Start the session on AWS compute, whose fixed egress address can be added to the allow list.";
    await render('github', {
      isLoading: false,
      data: {
        success: true,
        reviews: [
          {
            ...REVIEW,
            platform: 'github',
            status: 'failed',
            terminal_reason: 'github_ip_allow_list',
            error_message: message,
          },
        ],
        total: 1,
        hasMore: false,
      },
    });

    expect(dom.container.textContent).toContain('organization has an IP allow list');
    expect(dom.container.textContent).not.toContain('Check the repository integration permissions');
    expect(dom.container.textContent).toContain('Contact support');
  });

  it('shows a GitLab reconnect link alongside Retry for a rejected GitLab credential', async () => {
    const errorMessage = new GitLabReviewCredentialRejectedError('integration-1', 'group/project')
      .message;
    await render('gitlab', {
      isLoading: false,
      data: {
        success: true,
        reviews: [
          {
            ...REVIEW,
            platform: 'gitlab',
            status: 'failed',
            error_message: `Dispatch failed: ${errorMessage}`,
            pr_title: 'GitLab merge request',
          },
        ],
        total: 1,
        hasMore: false,
      },
    });

    const reconnectLink = Array.from(dom.container.querySelectorAll('a')).find(anchor =>
      anchor.textContent?.includes('Reconnect GitLab')
    );
    expect(reconnectLink?.getAttribute('href')).toBe('/integrations/gitlab');
    expect(findButton(dom.container, 'Retry')).toBeDefined();
  });

  it.each([
    ['github', 'GitHub pull request', 'GitHub URL'],
    ['gitlab', 'GitLab merge request', 'GitLab URL'],
  ] as const)(
    'keeps New job available on %s and opens the platform-labeled manual job dialog',
    async (platform, changeLabel, urlLabel) => {
      await render(platform, emptyState);

      const newJobButton = findButton(dom.container, 'New job');
      expect(newJobButton).toBeDefined();

      await act(async () => {
        newJobButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      });
      await flush();

      const dialog = dom.container.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('Start Code Reviewer job');
      expect(dialog?.textContent).toContain(`Review one ${changeLabel}`);
      expect(dialog?.textContent).toContain(urlLabel);
    }
  );

  it('invalidates the personal list query on stream completion without reloading the page', async () => {
    const reload = jest.fn();
    Object.defineProperty(dom.window.location, 'reload', {
      configurable: true,
      value: reload,
    });
    await render('github', {
      isLoading: false,
      data: {
        success: true,
        reviews: [{ ...REVIEW, platform: 'github', status: 'running' }],
        total: 1,
        hasMore: false,
      },
    });

    const viewProgress = findButton(dom.container, 'View Progress');
    expect(viewProgress).toBeDefined();
    await act(async () => {
      viewProgress?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await flush();

    const onComplete = mockStreamState.onComplete;
    expect(onComplete).toBeDefined();
    await act(async () => {
      onComplete?.();
    });
    await flush();

    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['codeReviews.listForUser', { limit: 10, offset: 0, platform: 'github' }],
    });
    expect(reload).not.toHaveBeenCalled();
  });

  it('invalidates the organization list query for the current page and keeps pagination/UI state', async () => {
    const reload = jest.fn();
    Object.defineProperty(dom.window.location, 'reload', {
      configurable: true,
      value: reload,
    });
    await render(
      'github',
      {
        isLoading: false,
        data: {
          success: true,
          reviews: [{ ...REVIEW, platform: 'github', status: 'running' }],
          total: 25,
          hasMore: true,
        },
      },
      'org-1'
    );

    const nextButton = findButton(dom.container, 'Next');
    expect(nextButton).toBeDefined();
    await act(async () => {
      nextButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await flush();
    expect(dom.container.textContent).toContain('Page 2 of 3');

    const viewProgress = findButton(dom.container, 'View Progress');
    await act(async () => {
      viewProgress?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await flush();

    const onComplete = mockStreamState.onComplete;
    expect(onComplete).toBeDefined();
    await act(async () => {
      onComplete?.();
    });
    await flush();

    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        'codeReviews.listForOrganization',
        { organizationId: 'org-1', limit: 10, offset: 10, platform: 'github' },
      ],
    });
    expect(dom.container.textContent).toContain('Page 2 of 3');
    expect(reload).not.toHaveBeenCalled();
  });

  it('keeps the stream completion callback identity stable across unrelated re-renders', async () => {
    await render('github', {
      isLoading: false,
      data: {
        success: true,
        reviews: [{ ...REVIEW, platform: 'github', status: 'running' }],
        total: 1,
        hasMore: false,
      },
    });

    const viewProgress = findButton(dom.container, 'View Progress');
    await act(async () => {
      viewProgress?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await flush();
    const firstOnComplete = mockStreamState.onComplete;

    const newJobButton = findButton(dom.container, 'New job');
    expect(newJobButton).toBeDefined();
    await act(async () => {
      newJobButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockStreamState.onComplete).toBe(firstOnComplete);
  });
});
