jest.mock('@/components/auth/AuthPageLayout', () => ({
  AuthPageLayout: ({ children }: { children: unknown }) => children,
}));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: ReactModule.ReactNode }) =>
    jest.requireActual<typeof ReactModule>('react').createElement('a', { href }, children),
}));

import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import React, { act, createElement, StrictMode } from 'react';
import type * as ReactModule from 'react';
import type { Root } from 'react-dom/client';
import { FinishSignOutClient } from './FinishSignOutClient';

// Jest compiles JSX with the classic runtime, which reads `React` from the global scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

// The page mounted with the real `finishPendingBrowserEnd` into a linkedom document; only
// `fetch`, the page location and storage are fakes. Each request stays open until the test answers
// it, and an answer arrives even after its signal aborted, as a reply already on the wire would.

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
const { parseHTML } = requireFromNext('linkedom') as LinkedomModule;

const DOM_GLOBALS = [
  'window',
  'document',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

const CALLBACK = '/users/sign_in?callbackPath=%2Fprofile';

type PendingFetch = {
  body: unknown;
  signal: AbortSignal | undefined;
  answer: (r: Response) => void;
};

describe('FinishSignOutClient', () => {
  const assign = jest.fn();
  const setItem = jest.fn((_key: string, _value: string) => undefined);
  let requests: PendingFetch[];
  let restoreDom: () => void;
  let root: Root | undefined;
  let container: Element;

  beforeEach(() => {
    requests = [];
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const name of DOM_GLOBALS) {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    }
    Object.defineProperties(window, {
      location: { value: { assign }, configurable: true },
      localStorage: { value: { setItem }, configurable: true },
    });
    Object.assign(globals, {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    restoreDom = () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    };
    const found = document.getElementById('root');
    if (!found) throw new Error('Missing test root');
    container = found;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      requests.push({
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        signal: init?.signal ?? undefined,
        answer: resolve,
      });
      return promise;
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    jest.restoreAllMocks();
    restoreDom();
    assign.mockClear();
    setItem.mockClear();
  });

  async function mount(strict: boolean) {
    // A static import would load `react-dom/client` before the linkedom globals above exist.
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
    const page = createElement(FinishSignOutClient, { callbackUrl: CALLBACK });
    await act(async () => {
      root?.render(strict ? createElement(StrictMode, null, page) : page);
    });
  }

  async function answer(request: PendingFetch | undefined, response: Response) {
    if (!request) throw new Error('Expected a request');
    await act(async () => {
      request.answer(response);
    });
  }

  const pendingPrepare = { action: 'prepare', revokeAllBrowsers: false, pendingEndOnly: true };

  test("Strict Mode's discarded mount never navigates, and the real mount finishes once", async () => {
    await mount(true);
    expect(requests.map(request => request.body)).toEqual([pendingPrepare, pendingPrepare]);
    const [discarded, real] = requests;
    expect(discarded?.signal?.aborted).toBe(true);
    expect(real?.signal?.aborted).toBe(false);

    await answer(discarded, Response.json({ status: 'nothing_pending' }, { status: 409 }));
    expect(assign).not.toHaveBeenCalled();
    await answer(real, Response.json({ status: 'nothing_pending' }, { status: 409 }));
    expect(assign.mock.calls).toEqual([[CALLBACK]]);
  });

  test('a page left while its end is in flight never navigates or tells peers', async () => {
    await mount(false);
    const [prepare] = requests;
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
    expect(prepare?.signal?.aborted).toBe(true);
    await answer(prepare, Response.json({ status: 'ended' }));
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('a 502 stays on the page with a retry, and the retry finishes the end', async () => {
    await mount(false);
    await answer(requests[0], new Response('{}', { status: 502 }));
    expect(container.textContent).toContain('Could not finish signing out');
    expect(assign).not.toHaveBeenCalled();

    const retry = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Try again'
    );
    if (!retry) throw new Error('Expected a Try again button');
    await act(async () => {
      retry.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(requests.map(request => request.body)).toEqual([pendingPrepare, pendingPrepare]);
    await answer(requests[1], Response.json({ status: 'prepared', receipt: 'r'.repeat(43) }));
    expect(requests[2]?.body).toEqual({ action: 'commit', receipt: 'r'.repeat(43) });
    await answer(requests[2], Response.json({ status: 'ended' }));
    expect(assign.mock.calls).toEqual([[CALLBACK]]);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  test('a 503 commit failure shows wait guidance, and the retry resumes the pinned receipt', async () => {
    const receipt = 'r'.repeat(43);
    await mount(false);
    await answer(requests[0], Response.json({ status: 'prepared', receipt }));
    expect(requests[1]?.body).toEqual({ action: 'commit', receipt });
    await answer(
      requests[1],
      new Response('{}', { status: 503, headers: { 'retry-after': '30' } })
    );

    expect(container.textContent).toContain('Could not finish signing out');
    expect(container.textContent).toContain('Wait 30 seconds, then try again.');
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();

    const retry = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Try again'
    );
    if (!retry) throw new Error('Expected a Try again button');
    await act(async () => {
      retry.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(requests.map(request => request.body)).toEqual([
      pendingPrepare,
      { action: 'commit', receipt },
      { action: 'commit', receipt },
    ]);
    await answer(requests[2], Response.json({ status: 'ended' }));
    expect(assign.mock.calls).toEqual([[CALLBACK]]);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  test('a 503 commit failure with Retry-After 1 uses the singular second guidance', async () => {
    const receipt = 's'.repeat(43);
    await mount(false);
    await answer(requests[0], Response.json({ status: 'prepared', receipt }));
    await answer(requests[1], new Response('{}', { status: 503, headers: { 'retry-after': '1' } }));
    expect(container.textContent).toContain('Wait 1 second, then try again.');
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('a 4xx prepare refusal renders the terminal refused state without a retry', async () => {
    await mount(false);
    await answer(requests[0], Response.json({ error: 'forbidden' }, { status: 403 }));

    expect(container.textContent).toContain('This sign-out cannot finish here');
    expect(container.textContent).toContain(
      "Kilo could not finish this browser's sign-out from this page. Close this page, then sign in again from Kilo."
    );
    const returnLink = [...container.querySelectorAll('a')].find(
      link => link.textContent === 'Return to Kilo'
    );
    expect(returnLink?.getAttribute('href')).toBe('/');
    expect(
      [...container.querySelectorAll('button')].some(button => button.textContent === 'Try again')
    ).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('a non-503 commit retry failure clears wait guidance and drops the pinned receipt', async () => {
    const receipt = 't'.repeat(43);
    await mount(false);
    await answer(requests[0], Response.json({ status: 'prepared', receipt }));
    await answer(
      requests[1],
      new Response('{}', { status: 503, headers: { 'retry-after': '30' } })
    );
    expect(container.textContent).toContain('Wait 30 seconds, then try again.');

    const retry = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Try again'
    );
    if (!retry) throw new Error('Expected a Try again button');
    await act(async () => {
      retry.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(requests[2]?.body).toEqual({ action: 'commit', receipt });
    await answer(requests[2], new Response('{}', { status: 502 }));

    expect(container.textContent).toContain('Could not finish signing out');
    expect(container.textContent).not.toContain('Wait 30 seconds, then try again.');

    const nextRetry = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Try again'
    );
    if (!nextRetry) throw new Error('Expected a Try again button');
    await act(async () => {
      nextRetry.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(requests[3]?.body).toEqual(pendingPrepare);
  });

  test('unmounting during a pinned-receipt resume commit aborts it and ignores its late reply', async () => {
    const receipt = 'u'.repeat(43);
    await mount(false);
    await answer(requests[0], Response.json({ status: 'prepared', receipt }));
    await answer(
      requests[1],
      new Response('{}', { status: 503, headers: { 'retry-after': '30' } })
    );

    const retry = [...container.querySelectorAll('button')].find(
      button => button.textContent === 'Try again'
    );
    if (!retry) throw new Error('Expected a Try again button');
    await act(async () => {
      retry.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    const resume = requests[2];
    expect(resume?.body).toEqual({ action: 'commit', receipt });
    expect(resume?.signal?.aborted).toBe(false);

    await act(async () => {
      root?.unmount();
    });
    root = undefined;
    expect(resume?.signal?.aborted).toBe(true);
    await answer(resume, Response.json({ status: 'ended' }));
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });
});
