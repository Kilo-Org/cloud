import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  PendingLinkForm as PendingLinkFormComponent,
  PendingLinkInitialView,
  pendingLinkErrorMessage as PendingLinkErrorMessageFn,
} from './PendingLinkForm';

// @swc/jest compiles JSX with the classic runtime, so React must be global
// for the component and these mock factories.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    className,
  }: {
    href: string;
    children?: React.ReactNode;
    className?: string;
  }) => createElement('a', { href, className }, children),
}));

jest.mock('next-auth/react', () => ({
  signIn: jest.fn(async () => undefined),
}));

jest.mock('@/lib/auth/browser-sign-out', () => ({
  useBrowserSignOut: () => async () => true,
}));

jest.mock('@/components/auth/SigninButton', () => ({
  SignInButton: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement('button', { type: 'button', onClick, disabled }, children),
}));

jest.mock('@/components/auth/sign-in/PasskeySignInButton', () => ({
  PasskeySignInButton: () => createElement('button', { type: 'button' }, 'Sign in with a passkey'),
}));

jest.mock('@/components/auth/sign-in/TurnstileView', () => ({
  TurnstileView: () => null,
}));

jest.mock('@/components/profile/SignInMethodCodeDialog', () => {
  class SignInMethodCodeStepError extends Error {}
  return {
    SignInMethodCodeDialog: () => null,
    SignInMethodCodeStepError,
  };
});

let PendingLinkForm!: typeof PendingLinkFormComponent;
let pendingLinkErrorMessage!: typeof PendingLinkErrorMessageFn;

// Dynamic import is required here: the jest.mock factories above must
// register before the component module loads.
beforeAll(async () => {
  ({ PendingLinkForm, pendingLinkErrorMessage } = await import('./PendingLinkForm'));
});

const EXPIRY = new Date(Date.now() + 15 * 60 * 1000).toISOString();

const stagedSummary = {
  proven: false,
  provider: 'github',
  email: 'claimed@example.com',
  displayName: 'Claimed Name',
  kind: 'existing_account',
  emailCode: true,
  expiresAt: EXPIRY,
};

const provenSummary = {
  ...stagedSummary,
  proven: true,
  accountEmail: 'owner@example.com',
  methods: ['google'],
};

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule | undefined;
  const candidates = [
    'linkedom',
    '../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom',
    '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom',
  ];
  for (const candidate of candidates) {
    try {
      linkedom = requireFromHere(candidate) as LinkedomModule;
      break;
    } catch {
      // Try the next resolution path.
    }
  }
  if (!linkedom) throw new Error('linkedom root missing');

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
    container: container as unknown as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Mounted = {
  container: HTMLElement;
  root?: Root;
  fetchMock: jest.Mock;
  cleanup: () => void;
};

let mounted: Mounted | undefined;

async function flush() {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mountForm(
  summary: Record<string, unknown>,
  props: {
    initialError?: string;
    confirm?: boolean;
    initialView?: PendingLinkInitialView;
  } = {}
) {
  const fetchMock = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => summary,
  }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  const dom = installDom();
  const entry: Mounted = {
    container: dom.container,
    fetchMock,
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(PendingLinkForm, props));
  });
  await flush();
  return entry;
}

function linkHrefs(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('a')).map(a => a.getAttribute('href') ?? '');
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('pendingLinkErrorMessage', () => {
  test.each([
    'SESSION_REQUIRED',
    'SESSION_UNAVAILABLE',
    'WRONG_ACCOUNT',
    'LINKING-FAILED',
    'ACCOUNT-ALREADY-LINKED',
    'PROVIDER-ALREADY-LINKED',
    'EXPIRED',
    'CODE_NOT_REQUESTED',
    'CODE_IN_PROGRESS',
    'INVALID_CODE',
    'TOO_MANY_ATTEMPTS',
    'TOO_MANY_CODES',
    'RATE_LIMITED',
    'EMAIL_CODE_NOT_ALLOWED',
    'EMAIL_DELIVERY_FAILED',
    'BLOCKED',
    'INVALID_ORIGIN',
  ])('renders a distinct message for %s', code => {
    const message = pendingLinkErrorMessage(code);
    expect(message.length).toBeGreaterThan(0);
    expect(message).not.toBe(pendingLinkErrorMessage('SOMETHING-UNKNOWN'));
  });

  test('falls back to a generic retryable message for unknown codes', () => {
    expect(pendingLinkErrorMessage('SOMETHING-UNKNOWN')).toContain('Try again');
  });
});

describe('PendingLinkForm proof gating', () => {
  test('pre-proof renders generic copy, the email-code block, and one generic sign-in link', async () => {
    const { container } = await mountForm(stagedSummary);
    const text = container.textContent ?? '';

    expect(text).toContain(
      'An account already uses this email address. Prove the account is yours to finish linking.'
    );
    expect(text).toContain('Email me a code');
    expect(text).toContain('Sign in with an existing method');
    expect(text).not.toContain('owner@example.com');
    expect(text).not.toContain('Continue with Google');
    expect(text).not.toContain('Or sign in with a method this account already has');
    expect(
      linkHrefs(container).some(href =>
        href.includes('callbackPath=%2Fapi%2Fauth%2Fpending-link%2Fcomplete')
      )
    ).toBe(true);
  });

  test('pre-proof wrong-account banner does not reveal the account email', async () => {
    const { container } = await mountForm(stagedSummary, { initialError: 'WRONG_ACCOUNT' });
    const text = container.textContent ?? '';

    expect(text).toContain('You signed in with a different account.');
    expect(text).toContain('account this request belongs to');
    expect(text).not.toContain('owner@example.com');
  });

  test('confirm with a staged summary renders the pre-proof view, not the confirmation', async () => {
    const { container } = await mountForm(stagedSummary, { confirm: true });
    const text = container.textContent ?? '';

    expect(text).toContain(
      'An account already uses this email address. Prove the account is yours to finish linking.'
    );
    expect(text).toContain('Sign in with an existing method');
    expect(text).not.toContain('We will email a code to');
    expect(text).not.toContain('owner@example.com');
  });

  test('confirm with a proven summary renders the confirmation view naming the account', async () => {
    const { container } = await mountForm(provenSummary, { confirm: true });
    const text = container.textContent ?? '';

    expect(text).toContain('Add GitHub (Claimed Name) to owner@example.com?');
    expect(text).toContain('We will email a code to owner@example.com to confirm.');
    expect(text).toContain('Add GitHub');
    expect(text).not.toContain('Sign in with an existing method');
  });

  test('proven non-confirm view keeps the per-method sign-in buttons', async () => {
    const { container } = await mountForm(provenSummary);
    const text = container.textContent ?? '';

    expect(text).toContain('owner@example.com');
    expect(text).toContain('Continue with Google');
    expect(text).not.toContain('Sign in with an existing method');
  });

  test('proven explicit_link confirm view needs no emailed code', async () => {
    const { container } = await mountForm(
      { ...provenSummary, kind: 'explicit_link', emailCode: false },
      { confirm: true }
    );
    const text = container.textContent ?? '';

    expect(text).toContain('Add GitHub (Claimed Name) to owner@example.com?');
    expect(text).toContain('Add GitHub');
    expect(text).not.toContain('We will email a code to');
  });
});

describe('PendingLinkForm server-prefetched initialView', () => {
  test('renders a proven initialView immediately without fetching', async () => {
    const { container, fetchMock } = await mountForm(stagedSummary, {
      initialView: { kind: 'ready', summary: provenSummary as never },
    });
    const text = container.textContent ?? '';

    expect(text).toContain('owner@example.com');
    expect(text).toContain('Continue with Google');
    expect(text).not.toContain('Loading...');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('renders an expired initialView immediately without fetching', async () => {
    const { container, fetchMock } = await mountForm(stagedSummary, {
      initialView: { kind: 'expired' },
    });

    expect(container.textContent ?? '').toContain('This request has expired');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('renders a ready initialView regardless of clock during the initial render', () => {
    // The server renders before hydration, and the first client render must
    // produce the same markup even if the link expires in between.
    const html = renderToStaticMarkup(
      createElement(PendingLinkForm, {
        initialView: {
          kind: 'ready',
          summary: {
            ...provenSummary,
            expiresAt: new Date(Date.now() - 1000).toISOString(),
          } as never,
        },
      })
    );

    expect(html).toContain('owner@example.com');
    expect(html).not.toContain('This request has expired');
  });

  test('treats an expired ready initialView as expired without fetching', async () => {
    const { container, fetchMock } = await mountForm(stagedSummary, {
      initialView: {
        kind: 'ready',
        summary: {
          ...stagedSummary,
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        } as never,
      },
    });

    expect(container.textContent ?? '').toContain('This request has expired');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('load-error initialView retries through the client fetch', async () => {
    const { container, fetchMock } = await mountForm(provenSummary, {
      initialView: { kind: 'load-error' },
    });
    expect(container.textContent ?? '').toContain('Something went wrong');
    expect(fetchMock).not.toHaveBeenCalled();

    const retry = Array.from(container.querySelectorAll('button')).find(button =>
      (button.textContent ?? '').includes('Try again')
    );
    if (!retry) throw new Error('missing Try again button');
    await act(async () => {
      retry.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent ?? '').toContain('owner@example.com');
  });

  test('syncs to a new initialView on soft navigation without fetching', async () => {
    const entry = await mountForm(stagedSummary, {
      initialView: { kind: 'ready', summary: stagedSummary as never },
    });
    expect(entry.container.textContent ?? '').not.toContain('owner@example.com');

    act(() => {
      entry.root?.render(
        createElement(PendingLinkForm, {
          initialView: { kind: 'ready', summary: provenSummary as never },
        })
      );
    });
    await flush();

    expect(entry.container.textContent ?? '').toContain('owner@example.com');
    expect(entry.fetchMock).not.toHaveBeenCalled();
  });

  test('without initialView still fetches on mount for compatibility', async () => {
    const { container, fetchMock } = await mountForm(provenSummary);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/pending-link');
    expect(container.textContent ?? '').toContain('owner@example.com');
  });
});
