import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
} from '@kilocode/uts-contracts';
import type { ServiceAccountCredentialsPanel as PanelComponentType } from './ServiceAccountCredentialsPanel';

jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
  };
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

const BOT_USER_ID = 'bot-1';
const ORGANIZATION_ID = 'org-1';

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: new URL('https://example.test/') }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  document.oninput = null;
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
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
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

describe('ServiceAccountCredentialsPanel credential limits', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let Panel: typeof PanelComponentType;
  let fetchMock: jest.Mock<typeof fetch>;
  const previousFetch = globalThis.fetch;

  function input(id: string) {
    const element = dom.container.querySelector(`#${id}`);
    if (!element) throw new Error(`Input missing: ${id}`);
    return element as HTMLInputElement;
  }

  function editInput(id: string, value: string) {
    const element = input(id);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    act(() => {
      setter.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function submitForm() {
    const form = dom.container.querySelector('form');
    if (!form) throw new Error('Form missing');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }

  function postBodies(): Array<Record<string, unknown>> {
    return fetchMock.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  }

  async function openTab(label: string) {
    const button = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes(label)
    );
    if (!button) throw new Error(`Button missing: ${label}`);
    await act(async () => {
      button.click();
    });
  }

  beforeEach(async () => {
    dom = installDom();
    fetchMock = jest.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return { ok: true, status: 204, json: async () => ({}) } as Response;
      }
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ token: 'kilo_bot_test' }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ keys: [], policies: [] }) } as Response;
    }) as unknown as jest.Mock<typeof fetch>;
    globalThis.fetch = fetchMock;
    const { createRoot } = await import('react-dom/client');
    ({ ServiceAccountCredentialsPanel: Panel } = await import('./ServiceAccountCredentialsPanel'));
    root = createRoot(dom.container);
    act(() => {
      root.render(
        createElement(Panel, {
          organizationId: ORGANIZATION_ID,
          botUserId: BOT_USER_ID,
          sessionRef: 'session-1',
        })
      );
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    dom?.cleanup();
    globalThis.fetch = previousFetch;
  });

  it('mints bot keys with the shared default lifetime and gateway inference scope', async () => {
    await openTab('API Keys (kilo_bot_)');
    expect(input(`sa-key-days-${BOT_USER_ID}`).getAttribute('max')).toBe(
      String(UTS_CREDENTIAL_MAX_LIFETIME_DAYS)
    );

    editInput(`sa-key-name-${BOT_USER_ID}`, 'deploy-worker');
    await act(async () => {
      submitForm();
    });

    expect(postBodies()).toEqual([
      {
        name: 'deploy-worker',
        expires_in_days: UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        bot_user_id: BOT_USER_ID,
      },
    ]);
  });

  it('rejects bot key lifetimes beyond the shared maximum', async () => {
    await openTab('API Keys (kilo_bot_)');
    editInput(`sa-key-name-${BOT_USER_ID}`, 'deploy-worker');
    editInput(`sa-key-days-${BOT_USER_ID}`, String(UTS_CREDENTIAL_MAX_LIFETIME_DAYS + 1));
    await act(async () => {
      submitForm();
    });

    expect(postBodies()).toEqual([]);
    expect(dom.container.textContent).toContain(
      `between 1 and ${UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days`
    );
  });

  it('submits valid OIDC trust policies up to the shared maximum TTL', async () => {
    await openTab('OIDC Trust Policies');
    expect(input(`sa-oidc-ttl-${BOT_USER_ID}`).getAttribute('min')).toBe(
      String(UTS_OIDC_MIN_TTL_SECONDS)
    );
    expect(input(`sa-oidc-ttl-${BOT_USER_ID}`).getAttribute('max')).toBe(
      String(UTS_OIDC_MAX_TTL_SECONDS)
    );

    editInput(`sa-oidc-name-${BOT_USER_ID}`, 'deploy-policy');
    editInput(`sa-oidc-sub-${BOT_USER_ID}`, 'repo:acme/app:ref:refs/heads/main');
    editInput(`sa-oidc-ttl-${BOT_USER_ID}`, String(UTS_OIDC_MAX_TTL_SECONDS));
    await act(async () => {
      submitForm();
    });

    const [body] = postBodies();
    expect(body).toMatchObject({
      name: 'deploy-policy',
      issuer: 'https://token.actions.githubusercontent.com',
      subject_pattern: 'repo:acme/app:ref:refs/heads/main',
      max_ttl_seconds: UTS_OIDC_MAX_TTL_SECONDS,
    });
  });

  it('rejects OIDC trust policies outside the shared TTL range', async () => {
    await openTab('OIDC Trust Policies');
    editInput(`sa-oidc-name-${BOT_USER_ID}`, 'deploy-policy');
    editInput(`sa-oidc-sub-${BOT_USER_ID}`, 'repo:acme/app:ref:refs/heads/main');
    editInput(`sa-oidc-ttl-${BOT_USER_ID}`, String(UTS_OIDC_MAX_TTL_SECONDS + 1));
    await act(async () => {
      submitForm();
    });

    expect(postBodies()).toEqual([]);
    expect(dom.container.textContent).toContain(
      `between ${UTS_OIDC_MIN_TTL_SECONDS} and ${UTS_OIDC_MAX_TTL_SECONDS} seconds`
    );
  });
});
