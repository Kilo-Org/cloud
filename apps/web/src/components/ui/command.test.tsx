import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type * as CommandModule from './command';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('lucide-react', () => ({
  Search: () => createElement('span'),
}));

jest.mock('cmdk', () => {
  type Props = React.HTMLAttributes<HTMLElement>;
  const primitive = (tag: string) =>
    React.forwardRef<HTMLElement, Props>(({ children, ...props }, ref) =>
      createElement(tag, { ...props, ref }, children)
    );
  const Command = primitive('div');
  return {
    Command: Object.assign(Command, {
      Input: primitive('input'),
      List: primitive('div'),
      Empty: primitive('div'),
      Group: primitive('div'),
      Separator: primitive('div'),
      Item: primitive('div'),
    }),
  };
});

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
  if (!container) throw new Error('command test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let CommandList: typeof CommandModule.CommandList;
let CommandItem: typeof CommandModule.CommandItem;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ CommandList, CommandItem } = await import('./command'));
  } finally {
    dom.cleanup();
  }
});

describe('command primitives id refs', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    jest.clearAllMocks();
    const dom = installDom();
    cleanup = dom.cleanup;
    container = dom.container;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function expectRefCleanup(Component: typeof CommandList | typeof CommandItem) {
    const cleanupRef = jest.fn<() => void>();
    const ref = jest.fn((node: HTMLElement | null) => (node ? () => cleanupRef() : undefined));
    root = createRoot(container);

    act(() => {
      root?.render(
        createElement(
          Component as React.ComponentType<{
            ref?: React.Ref<HTMLElement>;
            id?: string;
            children?: React.ReactNode;
          }>,
          { ref, id: 'custom-list' },
          'item'
        )
      );
    });

    const element = container.querySelector<HTMLElement>('#custom-list');
    expect(element).toBeTruthy();
    expect(ref).toHaveBeenCalledTimes(1);
    expect(ref.mock.calls[0]?.[0]).toBe(element);

    act(() => root?.unmount());
    root = undefined;

    expect(cleanupRef).toHaveBeenCalledTimes(1);
  }

  it('preserves cleanup returned by a callback ref on CommandList', () => {
    expectRefCleanup(CommandList);
  });

  it('preserves cleanup returned by a callback ref on CommandItem', () => {
    expectRefCleanup(CommandItem);
  });
});
