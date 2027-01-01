import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type * as CommandModule from './command';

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

let CommandList: typeof CommandModule.CommandList;
let CommandItem: typeof CommandModule.CommandItem;

beforeAll(async () => {
  const dom = installLinkedom({ globals: { React } });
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
    const dom = installLinkedom({ globals: { React } });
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
