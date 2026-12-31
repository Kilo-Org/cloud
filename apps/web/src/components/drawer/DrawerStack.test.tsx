import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import React, { act, createElement, useEffect } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type * as DrawerStackModule from './DrawerStack';
import type {
  DrawerStackActions,
  DrawerStackApi,
  DrawerStackHelpers,
  DrawerStackRenderContent,
} from './DrawerStack';

// Jest compiles JSX with the classic runtime, so component modules loaded after this point need
// a global React binding even though Next.js compiles them with the automatic runtime.
globalThis.React = React;

describe('motion dependency', () => {
  it('resolves the motion version pinned in package.json', () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, '../../../package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const installed = createRequire(__filename)('motion/package.json') as { version: string };
    expect(manifest.dependencies.motion).toBe('15.0.2');
    expect(installed.version).toBe(manifest.dependencies.motion);
  });
});

jest.mock('motion/react', () => {
  const ReactModule = jest.requireActual<typeof React>('react');
  const MotionDiv = ReactModule.forwardRef<HTMLDivElement, Record<string, unknown>>(
    function MockMotionDiv(
      { initial: _initial, animate: _animate, exit: _exit, transition: _transition, ...props },
      ref
    ) {
      return ReactModule.createElement('div', { ...props, ref });
    }
  );
  return {
    AnimatePresence: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement(ReactModule.Fragment, null, children),
    motion: { div: MotionDiv },
  };
});

jest.mock('@/components/ui/sonner', () => ({
  useDrawerToastOffset: () => undefined,
}));

type DrawerStackHook = () => DrawerStackApi<string>;

let createDrawerStack: typeof DrawerStackModule.createDrawerStack;
let createRoot: typeof createReactRoot;
let useDrawerStack: DrawerStackHook;
let useDrawerStackActions: () => DrawerStackActions<string>;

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
  let activeElement: Element | null = null;
  const setActiveElement = (element: Element | null) => {
    activeElement = element;
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      setActiveElement(this);
    },
  });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('Drawer test root missing');
  return {
    container: container as HTMLElement,
    window,
    restore: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

function Harness({ onReady }: { onReady: (api: DrawerStackApi<string>) => void }) {
  const api = useDrawerStack();
  useEffect(() => {
    onReady(api);
  }, [api, onReady]);
  return null;
}

function dispatchTab(target: HTMLElement, domWindow: { Event: typeof Event }, shiftKey: boolean) {
  const event = Object.assign(new domWindow.Event('keydown', { bubbles: true, cancelable: true }), {
    key: 'Tab',
    shiftKey,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('DrawerStack focus trap', () => {
  let container: HTMLElement;
  let domWindow: { Event: typeof Event };
  let restoreDom: () => void;
  let root: Root | undefined;
  let Provider: React.ComponentType<{
    children: React.ReactNode;
    renderContent: DrawerStackRenderContent<string>;
  }>;

  beforeAll(async () => {
    const dom = installDom();
    container = dom.container;
    domWindow = dom.window;
    restoreDom = dom.restore;
    ({ createRoot } = await import('react-dom/client'));
    const stackModule = await import('./DrawerStack');
    createDrawerStack = stackModule.createDrawerStack;
    const stack = createDrawerStack<string>();
    Provider = stack.DrawerStackProvider;
    useDrawerStack = stack.useDrawerStack as DrawerStackHook;
    useDrawerStackActions = stack.useDrawerStackActions;
  });

  afterAll(() => {
    restoreDom();
  });

  beforeEach(() => {
    container.replaceChildren();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
  });

  async function renderAndOpen() {
    let api: DrawerStackApi<string> | undefined;
    const currentRoot = createRoot(container);
    root = currentRoot;
    await act(async () => {
      currentRoot.render(
        createElement(Provider, {
          renderContent: entry =>
            createElement(
              'div',
              null,
              createElement('button', { type: 'button' }, 'First control'),
              createElement('h2', { tabIndex: -1 }, 'Drawer heading'),
              createElement('button', { type: 'button' }, `Content ${entry}`),
              createElement('button', { type: 'button' }, 'Last control')
            ),
          children: createElement(Harness, {
            onReady: value => {
              api = value;
            },
          }),
        })
      );
    });
    if (!api) throw new Error('Drawer stack api not captured');
    await act(async () => {
      api?.open('details');
    });

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    if (!dialog) throw new Error('Drawer dialog missing');
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')];
    if (buttons.length < 2) throw new Error('Drawer controls missing');
    return { dialog, first: buttons[0], last: buttons[buttons.length - 1] };
  }

  it('moves focus from the dialog container to the last control on Shift+Tab', async () => {
    const { dialog, last } = await renderAndOpen();
    dialog.focus();
    expect(document.activeElement).toBe(dialog);

    const event = dispatchTab(dialog, domWindow, true);

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  it('moves focus from the dialog container to the first control on Tab', async () => {
    const { dialog, first } = await renderAndOpen();
    dialog.focus();
    expect(document.activeElement).toBe(dialog);

    const event = dispatchTab(dialog, domWindow, false);

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it('leaves Tab to the browser from a tabIndex={-1} descendant inside the drawer', async () => {
    const { dialog } = await renderAndOpen();
    const heading = dialog.querySelector<HTMLElement>('h2');
    if (!heading) throw new Error('Drawer heading missing');

    heading.focus();
    expect(document.activeElement).toBe(heading);

    const forwards = dispatchTab(heading, domWindow, false);
    expect(forwards.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(heading);

    const backwards = dispatchTab(heading, domWindow, true);
    expect(backwards.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(heading);
  });

  it('keeps wrapping between the first and last drawer controls', async () => {
    const { dialog, first, last } = await renderAndOpen();

    first.focus();
    const backwards = dispatchTab(first, domWindow, true);
    expect(backwards.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    last.focus();
    const forwards = dispatchTab(last, domWindow, false);
    expect(forwards.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    expect(dialog.getAttribute('aria-modal')).toBe('true');
  });

  it('closes the top layer on Escape', async () => {
    const { dialog } = await renderAndOpen();
    const escape = Object.assign(new domWindow.Event('keydown', { bubbles: true }), {
      key: 'Escape',
    });
    act(() => {
      window.dispatchEvent(escape);
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(dialog.isConnected).toBe(false);
  });

  async function renderStack(renderContent: DrawerStackRenderContent<string>) {
    let api: DrawerStackApi<string> | undefined;
    const currentRoot = createRoot(container);
    root = currentRoot;
    await act(async () => {
      currentRoot.render(
        createElement(Provider, {
          renderContent,
          children: createElement(Harness, {
            onReady: value => {
              api = value;
            },
          }),
        })
      );
    });
    if (!api) throw new Error('Drawer stack api not captured');
    return {
      getApi: () => {
        if (!api) throw new Error('Drawer stack api not captured');
        return api;
      },
    };
  }

  it('keeps actions stable and skips action-only consumers on stack changes', async () => {
    let actionRenders = 0;
    let actions: DrawerStackActions<string> | undefined;
    function ActionsProbe() {
      actionRenders += 1;
      actions = useDrawerStackActions();
      return null;
    }

    let api: DrawerStackApi<string> | undefined;
    const currentRoot = createRoot(container);
    root = currentRoot;
    const renderContent: DrawerStackRenderContent<string> = entry => entry;
    await act(async () => {
      currentRoot.render(
        createElement(Provider, {
          renderContent,
          children: [
            createElement(Harness, {
              onReady: value => {
                api = value;
              },
            }),
            createElement(ActionsProbe),
          ],
        })
      );
    });
    if (!api || !actions) throw new Error('Drawer stack state not captured');
    const initialActions = actions;
    const initialActionRenders = actionRenders;
    const firstApi = api;

    await act(async () => {
      api?.push('a');
    });
    expect(actionRenders).toBe(initialActionRenders);
    expect(actions).toBe(initialActions);
    expect(api).not.toBe(firstApi);
    expect(api?.stack).toEqual(['a']);
    expect(api?.push).toBe(initialActions.push);
    expect(api?.open).toBe(initialActions.open);
    expect(api?.pop).toBe(initialActions.pop);
    expect(api?.replace).toBe(initialActions.replace);
    expect(api?.closeAll).toBe(initialActions.closeAll);

    await act(async () => {
      api?.replace('b');
    });
    await act(async () => {
      api?.pop();
    });
    expect(actionRenders).toBe(initialActionRenders);
    expect(actions).toBe(initialActions);
  });

  it('invokes renderContent once per entry and skips unchanged background entries', async () => {
    const contentCalls: string[] = [];
    const probeRenders: Record<string, number> = {};
    function Probe({ entry }: { entry: string }) {
      probeRenders[entry] = (probeRenders[entry] ?? 0) + 1;
      return createElement('div', null, entry);
    }
    const { getApi } = await renderStack(entry => {
      contentCalls.push(entry);
      return createElement(Probe, { entry });
    });

    await act(async () => {
      getApi().push('a');
    });
    await act(async () => {
      getApi().push('b');
    });
    expect(contentCalls).toEqual(['a', 'b']);
    expect(probeRenders).toEqual({ a: 1, b: 1 });

    await act(async () => {
      getApi().replace('c');
    });
    expect(contentCalls).toEqual(['a', 'b', 'c']);
    expect(probeRenders).toEqual({ a: 1, b: 1, c: 1 });

    await act(async () => {
      getApi().pop();
    });
    expect(contentCalls).toEqual(['a', 'b', 'c']);
    expect(probeRenders).toEqual({ a: 1, b: 1, c: 1 });
  });

  it('preserves per-entry helper semantics across stack changes', async () => {
    const helpersByEntry = new Map<string, DrawerStackHelpers<string>>();
    const { getApi } = await renderStack((entry, helpers) => {
      helpersByEntry.set(entry, helpers);
      return entry;
    });

    await act(async () => {
      getApi().push('a');
    });
    await act(async () => {
      getApi().push('b');
    });
    const backgroundHelpers = helpersByEntry.get('a');
    const topHelpers = helpersByEntry.get('b');
    if (!backgroundHelpers || !topHelpers) throw new Error('Drawer helpers missing');

    await act(async () => {
      topHelpers.pop();
    });
    expect(getApi().stack).toEqual(['a']);

    await act(async () => {
      getApi().push('b');
    });
    const nextTopHelpers = helpersByEntry.get('b');
    if (!nextTopHelpers) throw new Error('Drawer helpers missing');
    await act(async () => {
      nextTopHelpers.close();
    });
    expect(getApi().stack).toEqual(['a']);

    await act(async () => {
      getApi().push('b');
    });
    const lowerHelpers = helpersByEntry.get('b');
    if (!lowerHelpers) throw new Error('Drawer helpers missing');
    await act(async () => {
      getApi().push('c');
    });
    await act(async () => {
      lowerHelpers.pop();
    });
    expect(getApi().stack).toEqual(['a', 'b', 'c']);

    await act(async () => {
      backgroundHelpers.close();
    });
    expect(getApi().stack).toEqual([]);

    await act(async () => {
      getApi().open('same');
    });
    const firstHelpers = helpersByEntry.get('same');
    await act(async () => {
      getApi().replace('same');
    });
    const replacedHelpers = helpersByEntry.get('same');
    if (!firstHelpers || !replacedHelpers) throw new Error('Drawer helpers missing');
    expect(replacedHelpers).not.toBe(firstHelpers);

    await act(async () => {
      replacedHelpers.closeAll();
    });
    expect(getApi().stack).toEqual([]);
  });

  it('keeps background layer attributes and DOM when replacing the top entry', async () => {
    const { getApi } = await renderStack(entry => createElement('div', null, entry));

    await act(async () => {
      getApi().push('a');
    });
    await act(async () => {
      getApi().push('b');
    });
    const before = [...container.querySelectorAll<HTMLElement>('[role="dialog"]')];
    expect(before).toHaveLength(2);
    expect(before[0].getAttribute('aria-hidden')).toBe('true');
    expect(before[0].hasAttribute('inert')).toBe(true);
    expect(before[1].getAttribute('aria-modal')).toBe('true');

    await act(async () => {
      getApi().replace('c');
    });
    const after = [...container.querySelectorAll<HTMLElement>('[role="dialog"]')];
    expect(after).toHaveLength(2);
    expect(after[0]).toBe(before[0]);
    expect(after[0].getAttribute('aria-hidden')).toBe('true');
    expect(after[0].hasAttribute('inert')).toBe(true);
    expect(after[1].textContent).toContain('c');
  });
});
