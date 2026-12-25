import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
} from '@kilocode/uts-contracts';
import type * as PanelModule from './ServiceAccountCredentialsPanel';

// @swc/jest compiles the panel's JSX for the classic runtime, which reads React from scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockFetch = jest.fn<(...args: unknown[]) => Promise<unknown>>();

let ServiceAccountCredentialsPanel: typeof PanelModule.ServiceAccountCredentialsPanel;

beforeAll(async () => {
  ({ ServiceAccountCredentialsPanel } = await import('./ServiceAccountCredentialsPanel'));
});

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ keys: [], policies: [], token: 'kilo_bot_test' }),
  }));
  (globalThis as { fetch: unknown }).fetch = mockFetch;
});

afterEach(() => {
  jest.clearAllMocks();
});

const BASE = {
  organizationId: '00000000-0000-4000-8000-000000000001',
  botUserId: '00000000-0000-4000-8000-000000000002',
  sessionRef: 'session-reference',
};

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function linkedomModule(): LinkedomModule {
  const requireFromHere = createRequire(__filename);
  try {
    return requireFromHere('linkedom') as LinkedomModule;
  } catch {
    return requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }
}

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const { window, document } = linkedomModule().parseHTML(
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

function mount(): { container: HTMLElement; cleanup: () => void } {
  const dom = installDom();
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(React.createElement(ServiceAccountCredentialsPanel, BASE));
  });
  return {
    container: dom.container,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
}

type ReactHandlers = {
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  onClick?: () => void;
};

function reactProps(element: Element): ReactHandlers {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  const props = (element as unknown as Record<string, unknown>)[key];
  if (typeof props !== 'object' || props === null) throw new Error('not a React element');
  return props as ReactHandlers;
}

async function flush() {
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  });
}

function button(container: ParentNode, text: string): Element {
  const found = Array.from(container.querySelectorAll('button')).find(candidate =>
    candidate.textContent?.includes(text)
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

function input(container: ParentNode, id: string): HTMLInputElement {
  const found = container.querySelector(`#${id}`);
  if (!found) throw new Error(`input not found: ${id}`);
  return found as HTMLInputElement;
}

function setInput(element: Element, value: string) {
  act(() => {
    reactProps(element).onChange?.({ target: { value } });
  });
}

async function openTab(container: ParentNode, label: string) {
  act(() => {
    reactProps(button(container, label)).onClick?.();
  });
  await flush();
}

async function submitForm(container: ParentNode) {
  const form = container.querySelector('form');
  if (!form) throw new Error('form not found');
  act(() => {
    reactProps(form).onSubmit?.({ preventDefault: () => {} });
  });
  await flush();
}

function postCalls(): Array<{ url: string; body: Record<string, unknown> }> {
  return mockFetch.mock.calls
    .filter(call => (call[1] as RequestInit | undefined)?.method === 'POST')
    .map(call => ({
      url: String(call[0]),
      body: JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>,
    }));
}

describe('ServiceAccountCredentialsPanel contract constants', () => {
  it('uses shared lifetime, bounds, and gateway scope when minting bot keys', async () => {
    const panel = mount();
    try {
      await openTab(panel.container, 'API Keys');
      const days = input(panel.container, `sa-key-days-${BASE.botUserId}`);
      expect(days.value).toBe(String(UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS));
      expect(days.getAttribute('min')).toBe('1');
      expect(days.getAttribute('max')).toBe(String(UTS_CREDENTIAL_MAX_LIFETIME_DAYS));

      setInput(input(panel.container, `sa-key-name-${BASE.botUserId}`), 'prod-worker');
      await submitForm(panel.container);

      const posts = postCalls();
      expect(posts).toHaveLength(1);
      expect(posts[0]?.url).toContain('/bot-keys');
      expect(posts[0]?.body.expires_in_days).toBe(UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS);
      expect(posts[0]?.body.scope).toBe(KILO_GATEWAY_INFERENCE_SCOPE);
    } finally {
      panel.cleanup();
    }
  });

  it('rejects bot key lifetimes above the shared maximum', async () => {
    const panel = mount();
    try {
      await openTab(panel.container, 'API Keys');
      setInput(input(panel.container, `sa-key-name-${BASE.botUserId}`), 'prod-worker');
      setInput(
        input(panel.container, `sa-key-days-${BASE.botUserId}`),
        String(UTS_CREDENTIAL_MAX_LIFETIME_DAYS + 1)
      );
      await submitForm(panel.container);

      expect(postCalls()).toHaveLength(0);
      expect(panel.container.textContent).toContain(
        `Expiry must be an integer between 1 and ${UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days.`
      );
    } finally {
      panel.cleanup();
    }
  });

  it('accepts OIDC policy TTLs up to the effective issued maximum and renders bounds', async () => {
    const panel = mount();
    try {
      await openTab(panel.container, 'OIDC Trust Policies');
      const ttl = input(panel.container, `sa-oidc-ttl-${BASE.botUserId}`);
      expect(ttl.value).toBe(String(UTS_OIDC_DEFAULT_TTL_SECONDS));
      expect(ttl.getAttribute('min')).toBe(String(UTS_OIDC_MIN_TTL_SECONDS));
      expect(ttl.getAttribute('max')).toBe(String(UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS));
      expect(panel.container.textContent).toContain(
        `Max Token TTL (${UTS_OIDC_MIN_TTL_SECONDS}–${UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS}s)`
      );

      setInput(input(panel.container, `sa-oidc-name-${BASE.botUserId}`), 'prod-deploy-ci');
      setInput(
        input(panel.container, `sa-oidc-issuer-${BASE.botUserId}`),
        'https://idp.example.com'
      );
      setInput(input(panel.container, `sa-oidc-sub-${BASE.botUserId}`), 'my-service:*');
      setInput(ttl, String(UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS));
      await submitForm(panel.container);

      const posts = postCalls();
      expect(posts).toHaveLength(1);
      expect(posts[0]?.url).toContain('/oidc-policies');
      expect(posts[0]?.body.max_ttl_seconds).toBe(UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS);
      expect(UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS).toBe(UTS_ACCESS_TOKEN_LIFETIME_SECONDS);
    } finally {
      panel.cleanup();
    }
  });

  it('rejects OIDC trust policy TTLs above the effective issued maximum', async () => {
    const panel = mount();
    try {
      await openTab(panel.container, 'OIDC Trust Policies');
      setInput(input(panel.container, `sa-oidc-name-${BASE.botUserId}`), 'prod-deploy-ci');
      setInput(
        input(panel.container, `sa-oidc-issuer-${BASE.botUserId}`),
        'https://idp.example.com'
      );
      setInput(input(panel.container, `sa-oidc-sub-${BASE.botUserId}`), 'my-service:*');
      setInput(
        input(panel.container, `sa-oidc-ttl-${BASE.botUserId}`),
        String(UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS + 1)
      );
      await submitForm(panel.container);

      expect(postCalls()).toHaveLength(0);
      expect(panel.container.textContent).toContain(
        `Max TTL must be between ${UTS_OIDC_MIN_TTL_SECONDS} and ${UTS_OIDC_EFFECTIVE_MAX_TTL_SECONDS} seconds.`
      );
    } finally {
      panel.cleanup();
    }
  });
});
