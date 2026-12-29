import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OrganizationSetupWizard as OrganizationSetupWizardComponent } from './OrganizationSetupWizard';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type ChecklistData = {
  steps: { key: string; done: boolean }[];
  completedCount: number;
  totalCount: number;
  connectedPlatform: 'github' | null;
};

const checklistData: ChecklistData = {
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
const mockFetchChecklist = jest.fn<(organizationId: string) => Promise<ChecklistData>>();
let mockSearchParams = new URLSearchParams();

type MockElementProps = Record<string, unknown> & { children?: React.ReactNode };

const mockElement = (tag: string, props: Record<string, unknown>, children?: React.ReactNode) =>
  createElement(tag, props as React.HTMLAttributes<HTMLElement>, children);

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
jest.mock('motion/react', () => {
  const MotionSection = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return {
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
    motion: { section: MotionSection },
    useReducedMotion: () => false,
  };
});
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      getOnboardingChecklist: {
        queryOptions: ({ organizationId }: { organizationId: string }) => ({
          queryKey: ['checklist', organizationId],
          queryFn: () => mockFetchChecklist(organizationId),
        }),
      },
      getOnboardingSummary: {
        queryOptions: () => ({
          queryKey: ['summary'],
          queryFn: () => Promise.resolve({}),
        }),
      },
      reviewAgent: {
        toggleReviewAgent: {
          mutationOptions: () => ({ mutationFn: () => Promise.resolve() }),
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
  Button: ({ children, asChild: _asChild, ...props }: MockElementProps) =>
    mockElement('button', props, children),
  buttonVariants: () => '',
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

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      document: Document;
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      addEventListener: (type: string, listener: () => void) => void;
      removeEventListener: (type: string, listener: () => void) => void;
      dispatchEvent: (event: Event) => boolean;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/organizations/org-1/welcome') }
  );
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible',
  });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => undefined,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('OrganizationSetupWizard test root missing');
  return {
    container: container as HTMLElement,
    window,
    document,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let OrganizationSetupWizard: typeof OrganizationSetupWizardComponent;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ OrganizationSetupWizard } = await import('./OrganizationSetupWizard'));
  } finally {
    dom.cleanup();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('OrganizationSetupWizard initial checklist loading', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let domWindow: ReturnType<typeof installDom>['window'];
  let queryClient: QueryClient | undefined;

  beforeEach(() => {
    mockReplace.mockReset();
    mockPush.mockReset();
    mockFetchChecklist.mockReset();
    mockSearchParams = new URLSearchParams();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    queryClient?.clear();
    queryClient = undefined;
  });

  async function flush(rounds = 3) {
    for (let index = 0; index < rounds; index += 1) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  async function renderWizard(organizationId = 'org-1') {
    if (!root) {
      const dom = installDom();
      cleanup = dom.cleanup;
      domWindow = dom.window;
      root = createRoot(dom.container);
    }
    queryClient ??= new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient as QueryClient },
          createElement(OrganizationSetupWizard, { organizationId })
        )
      );
    });
    await flush();
  }

  function renderRoot() {
    return domWindow.document.getElementById('root') as HTMLElement;
  }

  it('shows loading with a single initial request while pending, then renders the checklist', async () => {
    const pending = deferred<ChecklistData>();
    mockFetchChecklist.mockReturnValue(pending.promise);
    await renderWizard();

    expect(mockFetchChecklist).toHaveBeenCalledTimes(1);
    expect(mockFetchChecklist).toHaveBeenCalledWith('org-1');
    expect(renderRoot().textContent).toContain('Checking organization setup…');
    expect(renderRoot().textContent).not.toContain('Source Control');

    await flush(5);
    expect(mockFetchChecklist).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(checklistData);
      await pending.promise;
    });
    await flush();

    expect(mockFetchChecklist).toHaveBeenCalledTimes(1);
    expect(renderRoot().textContent).toContain('Source Control');
    expect(renderRoot().textContent).toContain('0/3');
    expect(renderRoot().querySelector('[role="progressbar"]')?.getAttribute('aria-label')).toBe(
      '0 of 3 complete'
    );
  });

  it('focuses a deep-linked step heading once the checklist finishes loading', async () => {
    mockSearchParams = new URLSearchParams('step=code-reviewer');
    const pending = deferred<ChecklistData>();
    mockFetchChecklist.mockReturnValue(pending.promise);
    await renderWizard();

    expect(renderRoot().querySelector('#setup-code-reviewer-title')).toBeNull();
    const focus = jest.spyOn(domWindow.HTMLElement.prototype, 'focus');

    await act(async () => {
      pending.resolve(checklistData);
      await pending.promise;
    });
    await flush();

    const heading = renderRoot().querySelector('#setup-code-reviewer-title');
    expect(heading?.textContent).toBe('Turn on Code Reviewer');
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.contexts[0]).toBe(heading);
  });

  it('shows an error and retries the checklist request on demand', async () => {
    mockFetchChecklist
      .mockRejectedValueOnce(new Error('checklist backend unavailable'))
      .mockResolvedValueOnce(checklistData);
    await renderWizard();

    expect(mockFetchChecklist).toHaveBeenCalledTimes(1);
    expect(renderRoot().textContent).toContain('Could not check organization setup');
    expect(renderRoot().textContent).toContain('checklist backend unavailable');

    const retryButton = Array.from(renderRoot().querySelectorAll('button')).find(button =>
      button.textContent?.includes('Retry')
    );
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton?.dispatchEvent(new domWindow.Event('click', { bubbles: true }));
    });
    await flush();

    expect(mockFetchChecklist).toHaveBeenCalledTimes(2);
    expect(renderRoot().textContent).toContain('Source Control');
    expect(renderRoot().textContent).toContain('0/3');
  });
});
