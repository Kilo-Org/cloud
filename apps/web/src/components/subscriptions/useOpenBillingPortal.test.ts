import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as UseOpenBillingPortalModule from './useOpenBillingPortal';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockToastError = jest.fn();
const mockMutate =
  jest.fn<(input: { organizationId: string; returnUrl: string }) => Promise<{ url: string }>>();

jest.mock('sonner', () => ({
  toast: { error: mockToastError },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    organizations: {
      subscription: {
        getCustomerPortalUrl: { mutate: mockMutate },
      },
    },
  }),
}));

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
  window.location = { href: 'https://example.test/subscriptions' } as Location;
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
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type HookResult = ReturnType<typeof UseOpenBillingPortalModule.useOpenBillingPortal>;

let useOpenBillingPortal: typeof UseOpenBillingPortalModule.useOpenBillingPortal;

beforeAll(async () => {
  ({ useOpenBillingPortal } = await import('./useOpenBillingPortal'));
});

let mounted: { root?: Root; cleanup: () => void } | undefined;

beforeEach(() => {
  mockToastError.mockClear();
  mockMutate.mockReset();
});

afterEach(() => {
  if (mounted?.root) act(() => mounted?.root?.unmount());
  mounted?.cleanup();
  mounted = undefined;
});

function mountSiblings(organizationIds: [string, string, string]) {
  const dom = installDom();
  const entry: { root?: Root; cleanup: () => void } = { cleanup: dom.cleanup };
  mounted = entry;
  const hooks: HookResult[] = [];
  function Harness() {
    hooks[0] = useOpenBillingPortal(organizationIds[0]);
    hooks[1] = useOpenBillingPortal(organizationIds[1]);
    hooks[2] = useOpenBillingPortal(organizationIds[2]);
    return null;
  }
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(Harness));
  });
  return () => hooks;
}

describe('useOpenBillingPortal shared in-flight state', () => {
  it('shares loading state across sibling instances for the same organization', async () => {
    const getHooks = mountSiblings(['org-a', 'org-a', 'org-b']);
    const pending = createDeferred<{ url: string }>();
    mockMutate.mockReturnValue(pending.promise);

    act(() => {
      getHooks()[0].openBillingPortal();
      getHooks()[0].openBillingPortal();
    });

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(getHooks()[0].isOpeningPortal).toBe(true);
    expect(getHooks()[1].isOpeningPortal).toBe(true);
    expect(getHooks()[2].isOpeningPortal).toBe(false);

    act(() => {
      getHooks()[1].openBillingPortal();
    });
    expect(mockMutate).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.reject(new Error('portal unavailable'));
      await pending.promise.catch(() => undefined);
    });

    expect(mockToastError).toHaveBeenCalledWith('portal unavailable');
    expect(getHooks()[0].isOpeningPortal).toBe(false);
    expect(getHooks()[1].isOpeningPortal).toBe(false);
    expect(getHooks()[2].isOpeningPortal).toBe(false);
  });

  it('isolates in-flight state between different organizations', async () => {
    const getHooks = mountSiblings(['org-a', 'org-b', 'org-c']);
    const pendingA = createDeferred<{ url: string }>();
    const pendingB = createDeferred<{ url: string }>();
    mockMutate.mockReturnValueOnce(pendingA.promise).mockReturnValueOnce(pendingB.promise);

    act(() => {
      getHooks()[0].openBillingPortal();
      getHooks()[1].openBillingPortal();
    });

    expect(mockMutate).toHaveBeenCalledTimes(2);
    expect(getHooks()[0].isOpeningPortal).toBe(true);
    expect(getHooks()[1].isOpeningPortal).toBe(true);
    expect(getHooks()[2].isOpeningPortal).toBe(false);

    await act(async () => {
      pendingA.reject(new Error('org-a failed'));
      pendingB.reject(new Error('org-b failed'));
      await Promise.all([
        pendingA.promise.catch(() => undefined),
        pendingB.promise.catch(() => undefined),
      ]);
    });

    expect(getHooks()[0].isOpeningPortal).toBe(false);
    expect(getHooks()[1].isOpeningPortal).toBe(false);
    expect(getHooks()[2].isOpeningPortal).toBe(false);
  });
});
