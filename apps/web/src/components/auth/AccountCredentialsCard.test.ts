import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as CardModule from './AccountCredentialsCard';

// @swc/jest compiles the card's JSX for the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockQueryClient = { removeQueries: jest.fn() };
const mockRefetch = jest.fn<() => Promise<unknown>>(async () => ({}));
const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueryResult: {
  data: { status: 'ready'; keys: unknown[] } | undefined;
  isError: boolean;
  error: Error | null;
  refetch: () => Promise<unknown>;
} = {
  data: undefined,
  isError: false,
  error: null,
  refetch: mockRefetch,
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQueryResult,
  useQueryClient: () => mockQueryClient,
}));

jest.mock('@/components/ui/alert-dialog', () => {
  const Context = React.createContext(false);

  function AlertDialog({ open, children }: { open: boolean; children?: React.ReactNode }) {
    return React.createElement(Context.Provider, { value: open }, children);
  }

  function AlertDialogContent({ children }: { children?: React.ReactNode }) {
    return React.useContext(Context)
      ? React.createElement('div', { role: 'dialog' }, children)
      : null;
  }

  const block = (tag: string) =>
    function Block({ children, ...props }: Record<string, unknown> & { children?: unknown }) {
      return React.createElement(tag, props, children as React.ReactNode);
    };

  return {
    AlertDialog,
    AlertDialogContent,
    AlertDialogHeader: block('div'),
    AlertDialogFooter: block('div'),
    AlertDialogTitle: block('h2'),
    AlertDialogDescription: block('p'),
    AlertDialogCancel: block('button'),
    AlertDialogAction: block('button'),
  };
});

let AccountCredentialsCard: typeof CardModule.AccountCredentialsCard;
let credentialSignInPath: typeof CardModule.credentialSignInPath;

beforeAll(async () => {
  // @swc/jest does not hoist jest.mock above static imports, so the card loads only after the
  // query and dialog doubles above are installed.
  ({ AccountCredentialsCard, credentialSignInPath } = await import('./AccountCredentialsCard'));
});

beforeEach(() => {
  mockQueryResult.data = { status: 'ready', keys: [] };
  mockQueryResult.isError = false;
  mockQueryResult.error = null;
  mockFetch.mockReset();
  (globalThis as { fetch: unknown }).fetch = mockFetch;
});

afterEach(() => {
  jest.clearAllMocks();
});

const BASE = {
  allowCreate: true,
  sessionRef: 'session-reference',
  canSignIn: true,
};

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

const ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'MacBook CLI',
  org: null,
  scope: 'kilo-gateway:inference',
  last_four: '9a4c',
  expires_at: inDays(200),
  last_used_at: hoursAgo(2),
};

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
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
  ];
  for (const name of names) previous.set(name, globals[name]);
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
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
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

function mountCard(props: Record<string, unknown> = {}): {
  container: HTMLElement;
  root: Root;
  cleanup: () => void;
} {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(createElement(AccountCredentialsCard, { ...BASE, ...props }));
  });
  return {
    container: dom.container,
    root,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

function button(container: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found as HTMLButtonElement;
}

type ReactHandlers = {
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
};

/** The props React attached, for events linkedom cannot raise itself. */
function reactProps(element: Element): ReactHandlers {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  const props = (element as unknown as Record<string, unknown>)[key];
  if (typeof props !== 'object' || props === null) throw new Error('not a React element');
  // React's private props bag; the two handlers are the only reads.
  return props as ReactHandlers;
}

async function flush() {
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  });
}

describe('credentialSignInPath', () => {
  test('a fresh setup uses the server-provided path, reauth keeps its own start', () => {
    expect(credentialSignInPath(false, null, '/profile')).toBe(
      '/api/auth/uts/start?callbackPath=%2Fprofile'
    );
    expect(
      credentialSignInPath(false, 'session-reference', '/profile', '/api/auth/uts/cohort-start')
    ).toBe('/api/auth/uts/cohort-start?callbackPath=%2Fprofile');
    expect(credentialSignInPath(true, 'session-reference', '/profile')).toBe(
      '/api/auth/uts/start?callbackPath=%2Fprofile&reauth=session-reference'
    );
    expect(credentialSignInPath(true, null, '/profile', '/api/auth/uts/cohort-start')).toBe(
      '/api/auth/uts/cohort-start?callbackPath=%2Fprofile'
    );
  });
});

describe('AccountCredentialsCard last used', () => {
  it('shows a personal token’s last use with an exact UTC timestamp, and Never used otherwise', () => {
    mockQueryResult.data = {
      status: 'ready',
      keys: [
        ROW,
        {
          ...ROW,
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Staging Script',
          last_four: '7e21',
          last_used_at: null,
        },
      ],
    };

    const markup = renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));

    expect(markup).toContain('MacBook CLI');
    expect(markup).toContain('kilo_pat_…9a4c');
    expect(markup).toContain('Inference');
    expect(markup).toContain('Last used');
    expect(markup).toContain('UTC');
    expect(markup).toContain('Never used');
    expect(markup).toContain(ROW.last_used_at);
    expect(markup).toMatch(/<time[^>]+>/);
    expect(markup).toMatch(/\d{1,2}:\d{2}:\d{2}/);
    expect(markup).not.toContain('kilo_bot_');
  });

  it('shows an organization bot key’s last use, masked chip and Keep key control', () => {
    mockQueryResult.data = {
      status: 'ready',
      keys: [
        {
          ...ROW,
          name: 'Deploy bot',
          org: '33333333-3333-4333-8333-333333333333',
          last_four: 'wxyz',
          last_used_at: hoursAgo(5),
          stops_at: inDays(3),
        },
      ],
    };

    const markup = renderToStaticMarkup(
      createElement(AccountCredentialsCard, {
        ...BASE,
        orgId: '33333333-3333-4333-8333-333333333333',
      })
    );

    expect(markup).toContain('kilo_bot_…wxyz');
    expect(markup).toContain('Last used');
    expect(markup).toContain('Keep key');
    expect(markup).toContain('unless kept');
    expect(markup).not.toContain('kilo_pat_');
  });

  it('distinguishes expired, expiring today and expiring within 14 days', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 5, 12, 0, 0));
    try {
      mockQueryResult.data = {
        status: 'ready',
        keys: [
          { ...ROW, id: 'expired', name: 'Expired', expires_at: '2026-12-05T11:00:00.000Z' },
          { ...ROW, id: 'today', name: 'Today', expires_at: '2026-12-05T18:00:00.000Z' },
          { ...ROW, id: 'soon', name: 'Soon', expires_at: '2026-12-12T12:00:00.000Z' },
          { ...ROW, id: 'later', name: 'Later', expires_at: '2027-01-20T12:00:00.000Z' },
        ],
      };

      const markup = renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));

      expect(markup).toContain('Expired');
      expect(markup).toContain('Expires today');
      expect(markup).toContain('Expires in 7 days');
      expect(markup).not.toContain('Expires in 46 days');
    } finally {
      clock.mockRestore();
    }
  });

  it('offers the header create control for an existing token list', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const markup = renderToStaticMarkup(createElement(AccountCredentialsCard, BASE));
    expect(markup).toContain('New token');
  });
});

describe('AccountCredentialsCard create panel', () => {
  it('opens from the header and syncs the 30d, 90d, 180d and 1y presets with the days input', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const mounted = mountCard();
    try {
      expect(mounted.container.querySelector('input[name="days"]')).toBeNull();

      act(() => button(mounted.container, 'New token').click());
      const days = mounted.container.querySelector<HTMLInputElement>('input[name="days"]');
      expect(days?.value).toBe('90');

      act(() => button(mounted.container, '1y').click());
      expect(days?.value).toBe('365');

      act(() => button(mounted.container, '30d').click());
      expect(days?.value).toBe('30');

      act(() => button(mounted.container, '180d').click());
      expect(days?.value).toBe('180');

      expect(
        mounted.container.querySelector('input[name="name"]')?.getAttribute('placeholder')
      ).toBe('e.g. MacBook CLI, GitHub Actions');
      expect(mounted.container.textContent).toContain('Max 365 days');
      expect(mounted.container.textContent).toContain('Create token');
    } finally {
      mounted.cleanup();
    }
  });

  it('opens the create panel by itself when the account has no tokens', () => {
    mockQueryResult.data = { status: 'ready', keys: [] };
    const mounted = mountCard();
    try {
      expect(mounted.container.querySelector('input[name="name"]')).not.toBeNull();
      expect(mounted.container.textContent).toContain('Create token');
    } finally {
      mounted.cleanup();
    }
  });

  it('shows the dashed empty state when creation is unavailable', () => {
    mockQueryResult.data = { status: 'ready', keys: [] };
    const markup = renderToStaticMarkup(
      createElement(AccountCredentialsCard, { ...BASE, allowCreate: false })
    );

    expect(markup).toContain('No personal access tokens yet');
    expect(markup).toContain('New token creation is unavailable');
    expect(markup).not.toContain('aria-expanded');
  });

  it('returns focus to the header control when the create form is cancelled', () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    const mounted = mountCard();
    try {
      const header = button(mounted.container, 'New token');
      const focus = jest.fn();
      header.focus = focus;

      act(() => header.click());
      act(() => button(mounted.container, 'Cancel').click());

      expect(focus).toHaveBeenCalledTimes(1);
      expect(mounted.container.querySelector('input[name="name"]')).toBeNull();
    } finally {
      mounted.cleanup();
    }
  });

  it('keeps the one-time secret when the list refresh fails', async () => {
    mockQueryResult.data = { status: 'ready', keys: [ROW] };
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'kilo_pat_secret' }) });
    const mounted = mountCard();
    try {
      act(() => button(mounted.container, 'New token').click());
      const nameInput = mounted.container.querySelector<HTMLInputElement>('input[name="name"]');
      act(() => reactProps(nameInput!).onChange?.({ target: { value: 'CI' } }));
      const form = mounted.container.querySelector('form');
      act(() => reactProps(form!).onSubmit?.({ preventDefault() {} }));
      await flush();

      expect(mounted.container.textContent).toContain('Token created — copy it now');

      expect(
        mounted.container.querySelector<HTMLInputElement>('input[aria-label="New token"]')?.value
      ).toBe('kilo_pat_secret');

      mockQueryResult.data = undefined;
      mockQueryResult.isError = true;
      mockQueryResult.error = new Error('Couldn’t load keys. Try again.');
      act(() => mounted.root.render(createElement(AccountCredentialsCard, BASE)));

      expect(mounted.container.textContent).toContain('Token created — copy it now');
      expect(
        mounted.container.querySelector<HTMLInputElement>('input[aria-label="New token"]')?.value
      ).toBe('kilo_pat_secret');
      expect(mounted.container.textContent).toContain('Couldn’t load keys. Try again.');
    } finally {
      mounted.cleanup();
    }
  });
});
