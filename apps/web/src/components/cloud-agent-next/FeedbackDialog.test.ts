import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as ReactModule from 'react';
import type * as FeedbackDialogModule from './FeedbackDialog';

let mockNextQuery: () => Promise<unknown> = () => Promise.resolve([]);

jest.mock('jotai', () => ({
  useAtomValue: (key: string) => {
    const values: Record<string, unknown> = {
      messagesList: [],
      isStreaming: false,
      sessionId: 'session-synthetic',
      activeSessionType: 'cloud-agent',
      sessionConfig: null,
    };
    return values[key];
  },
}));

jest.mock('./CloudAgentProvider', () => ({
  useManager: () => ({
    atoms: {
      messagesList: 'messagesList',
      isStreaming: 'isStreaming',
      sessionId: 'sessionId',
      activeSessionType: 'activeSessionType',
      sessionConfig: 'sessionConfig',
    },
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cloudAgentNextFeedback: {
      list: {
        queryOptions: (input: unknown) => {
          const queryFactory = mockNextQuery;
          return {
            queryKey: [['cloudAgentNextFeedback', 'list'], { input, type: 'query' }],
            queryFn: () => queryFactory(),
          };
        },
        queryFilter: () => ({ queryKey: [['cloudAgentNextFeedback', 'list']] }),
      },
      create: {
        mutationOptions: (options: Record<string, unknown>) => ({
          mutationFn: () => Promise.resolve(undefined),
          ...options,
        }),
      },
    },
  }),
}));

jest.mock('@/components/ui/dialog', () => {
  const react = jest.requireActual<typeof ReactModule>('react');
  const block =
    (tag: string) =>
    ({ children, className }: { children?: ReactNode; className?: string }) =>
      react.createElement(tag, { className }, children);

  return {
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? react.createElement(react.Fragment, null, children) : null,
    DialogContent: block('div'),
    DialogDescription: block('p'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
  };
});

// Loaded after the jest.mock registrations above: @swc/jest does not hoist
// jest.mock above imports, so a static import would bind the real modules.
let FeedbackDialog: typeof FeedbackDialogModule.FeedbackDialog;
let feedbackModelForSession: typeof FeedbackDialogModule.feedbackModelForSession;

beforeAll(async () => {
  ({ FeedbackDialog, feedbackModelForSession } = await import('./FeedbackDialog'));
});

Object.assign(globalThis, { React });

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & { Event: typeof Event };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'self']) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements = {
    React,
    window,
    document,
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

describe('feedbackModelForSession', () => {
  it('retains the Gateway model only for Cloud Agent feedback', () => {
    expect(feedbackModelForSession('cloud-agent', 'anthropic/claude-sonnet-4')).toBe(
      'anthropic/claude-sonnet-4'
    );
    expect(feedbackModelForSession('remote', 'private-provider/private-model')).toBeUndefined();
    expect(feedbackModelForSession('read-only', 'private-provider/private-model')).toBeUndefined();
    expect(feedbackModelForSession(null, 'private-provider/private-model')).toBeUndefined();
  });
});

describe('FeedbackDialog history cache scope', () => {
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let root: Root | null = null;

  async function settle() {
    for (let index = 0; index < 6; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  async function renderDialog(props: {
    currentUserId: string;
    organizationId?: string;
    query: () => Promise<unknown>;
  }) {
    mockNextQuery = props.query;
    root = createRoot(dom.container);
    act(() => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(FeedbackDialog, {
            currentUserId: props.currentUserId,
            open: true,
            onOpenChange: jest.fn(),
            organizationId: props.organizationId,
          })
        )
      );
    });
    await settle();
  }

  function unmountDialog() {
    act(() => {
      root?.unmount();
    });
    root = null;
  }

  function feedbackResponse(feedbackText: string) {
    return [
      {
        id: `feedback-${feedbackText}`,
        feedback_text: feedbackText,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ];
  }

  async function expectScopedTransition(
    first: { currentUserId: string; organizationId?: string },
    second: { currentUserId: string; organizationId?: string }
  ) {
    const canary = `synthetic-feedback-canary-${first.currentUserId}-${first.organizationId ?? 'personal'}`;

    await renderDialog({
      ...first,
      query: () => Promise.resolve(feedbackResponse(canary)),
    });
    expect(dom.container.textContent).toContain(canary);
    unmountDialog();

    await renderDialog({
      ...second,
      query: () => new Promise(() => undefined),
    });
    expect(dom.container.textContent).not.toContain(canary);
    unmountDialog();
  }

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    dom = installDom();
  });

  afterEach(() => {
    if (root) unmountDialog();
    queryClient.clear();
    dom.cleanup();
    jest.restoreAllMocks();
  });

  it('does not render one user feedback history for another user', async () => {
    await expectScopedTransition(
      { currentUserId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-a' },
      { currentUserId: '00000000-0000-4000-8000-000000000002', organizationId: 'org-a' }
    );
  });

  it('does not render feedback history across organization contexts', async () => {
    await expectScopedTransition(
      { currentUserId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-a' },
      { currentUserId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-b' }
    );
  });

  it('does not render organization feedback history in the personal context', async () => {
    await expectScopedTransition(
      { currentUserId: '00000000-0000-4000-8000-000000000001', organizationId: 'org-a' },
      { currentUserId: '00000000-0000-4000-8000-000000000001' }
    );
  });
});
