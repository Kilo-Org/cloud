import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type { OpenAiChatGptCard as OpenAiChatGptCardComponent } from '@/components/organizations/byok/OpenAiChatGptCard';
import type { ChatGptSharedServicesCard as ChatGptSharedServicesCardComponent } from './ChatGptSharedServicesCard';
import type { ChatGptConnectionCardStateMachineProps } from './ChatGptConnectionCard';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockReplace = jest.fn<(href: string) => void>();
const mockRouter = { replace: mockReplace };
let mockSearchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: { state: 'disconnected' },
    isError: false,
    refetch: jest.fn(),
  }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({
    invalidateQueries: jest.fn(),
    cancelQueries: jest.fn(),
  }),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryOptions = () => ({});
  const mutationOptions = () => ({});
  const pathKey = () => ['models'];
  return {
    useTRPC: () => ({
      openAiChatGpt: {
        status: { queryOptions, queryKey: () => ['status'] },
        disconnect: { mutationOptions },
        setEnabled: { mutationOptions },
      },
      user: { linkAuthProvider: { mutationOptions } },
      byok: { listConnectionModels: { queryOptions } },
      models: { preferred: { queryOptions }, selectorList: { pathKey } },
    }),
  };
});

jest.mock('sonner', () => ({ toast: { error: jest.fn() } }));

jest.mock('@/components/profile/SignInMethodCodeDialog', () => ({
  SignInMethodCodeDialog: () => null,
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children: ReactNode; open?: boolean }) => (open ? children : null),
  DialogTrigger: 'button',
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogHeader: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  DialogDescription: ({ children }: { children: ReactNode }) => children,
  DialogFooter: ({ children }: { children: ReactNode }) => children,
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('ChatGptConnectionCard test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let OpenAiChatGptCard: typeof OpenAiChatGptCardComponent;
let ChatGptSharedServicesCard: typeof ChatGptSharedServicesCardComponent;

describe('ChatGptConnectionCard OAuth error query parameter', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(async () => {
    mockReplace.mockReset();
    mockSearchParams = new URLSearchParams();
    const dom = installDom();
    cleanup = dom.cleanup;
    // React DOM probes the DOM when it loads, so install the test window first.
    const [{ createRoot: createRootInDom }, personal, shared] = await Promise.all([
      import('react-dom/client'),
      import('@/components/organizations/byok/OpenAiChatGptCard'),
      import('./ChatGptSharedServicesCard'),
    ]);
    OpenAiChatGptCard = personal.OpenAiChatGptCard;
    ChatGptSharedServicesCard = shared.ChatGptSharedServicesCard;
    root = createRootInDom(dom.container);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function renderCard(element: React.ReactElement): Promise<HTMLElement> {
    await act(async () => {
      root?.render(element);
    });
    const container = globalThis.document.getElementById('root');
    if (!container) throw new Error('ChatGptConnectionCard test root missing');
    return container;
  }

  it('personal card reads and clears only the legacy personal error parameter', async () => {
    mockSearchParams = new URLSearchParams(
      'openai_error=access_denied&openai_shared_services_error=other&tab=connection'
    );
    const container = await renderCard(
      createElement(OpenAiChatGptCard, {
        codeChallenge: null,
        onCodeChallengeChange: jest.fn(),
      })
    );

    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith(
      '/byok?openai_shared_services_error=other&tab=connection'
    );
    expect(container.textContent).toContain('ChatGPT was not connected. Try again.');
  });

  it('personal card ignores the shared-services error parameter', async () => {
    mockSearchParams = new URLSearchParams('openai_shared_services_error=access_denied');
    const container = await renderCard(
      createElement(OpenAiChatGptCard, {
        codeChallenge: null,
        onCodeChallengeChange: jest.fn(),
      })
    );

    expect(mockReplace).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('ChatGPT was not connected');
  });

  it('shared-services card reads and clears only the shared-services error parameter', async () => {
    mockSearchParams = new URLSearchParams(
      'openai_shared_services_error=access_denied&openai_error=other&tab=connection'
    );
    const container = await renderCard(
      createElement(ChatGptSharedServicesCard, {
        organizationId: 'org-1',
        codeChallenge: null,
        onCodeChallengeChange: jest.fn(),
      })
    );

    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith(
      '/organizations/org-1/byok?openai_error=other&tab=connection'
    );
    expect(container.textContent).toContain('ChatGPT was not connected. Try again.');
  });

  it('shared-services card ignores the legacy personal error parameter', async () => {
    mockSearchParams = new URLSearchParams('openai_error=access_denied');
    const container = await renderCard(
      createElement(ChatGptSharedServicesCard, {
        organizationId: 'org-1',
        codeChallenge: null,
        onCodeChallengeChange: jest.fn(),
      })
    );

    expect(mockReplace).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('ChatGPT was not connected');
  });

  it('requires an organization id only for the shared-services variant', () => {
    type SharedServicesProps = Extract<
      ChatGptConnectionCardStateMachineProps,
      { variant: 'shared_services' }
    >;
    type PersonalProps = Extract<ChatGptConnectionCardStateMachineProps, { variant: 'personal' }>;
    const sharedOrganizationId: SharedServicesProps['organizationId'] = 'org-1';
    const personalOrganizationId: PersonalProps['organizationId'] = undefined;
    const sharedRequiresOrganizationId: {} extends Pick<SharedServicesProps, 'organizationId'>
      ? false
      : true = true;
    const personalAllowsOmittedOrganizationId: {} extends Pick<PersonalProps, 'organizationId'>
      ? true
      : false = true;

    expect([
      sharedOrganizationId,
      personalOrganizationId,
      sharedRequiresOrganizationId,
      personalAllowsOmittedOrganizationId,
    ]).toEqual(['org-1', undefined, true, true]);
  });
});
