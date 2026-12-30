import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import type * as ReactDOMClient from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type * as RepositoryFilterModule from './RepositoryFilter';

Object.assign(globalThis, { React });

jest.mock(
  'lucide-react',
  () =>
    new Proxy(
      {},
      {
        get:
          () =>
          ({ className }: { className?: string }) =>
            React.createElement('span', { className }),
      }
    )
);

jest.mock('@/components/ui/popover', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const PopoverContext = ReactActual.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }>({ open: false, onOpenChange: () => {} });

  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children?: React.ReactNode;
    }) =>
      ReactActual.createElement(
        PopoverContext.Provider,
        { value: { open, onOpenChange } },
        children
      ),
    PopoverTrigger: ({ asChild, children }: { asChild?: boolean; children?: React.ReactNode }) => {
      const context = ReactActual.useContext(PopoverContext);
      if (!asChild || !ReactActual.isValidElement(children)) return children;
      const child = children as React.ReactElement<{
        disabled?: boolean;
        onClick?: (event: unknown) => void;
      }>;
      return ReactActual.cloneElement(child, {
        onClick: (event: unknown) => {
          child.props.onClick?.(event);
          if (!child.props.disabled) context.onOpenChange(!context.open);
        },
      });
    },
    PopoverContent: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', { 'data-popover-content': 'true' }, children),
  };
});

jest.mock('@/components/ui/command', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const CommandItem = ({
    value,
    onSelect,
    children,
    style,
  }: {
    value: string;
    onSelect?: (value: string) => void;
    children?: React.ReactNode;
    style?: React.CSSProperties;
  }) => {
    if (value === '__all_repositories__') {
      const globals = globalThis as typeof globalThis & {
        __repositoryFilterAllRowRenders?: number;
      };
      globals.__repositoryFilterAllRowRenders = (globals.__repositoryFilterAllRowRenders ?? 0) + 1;
    }
    return ReactActual.createElement(
      'div',
      {
        'data-command-item': 'true',
        'data-value': value,
        style,
        onClick: () => onSelect?.(value.toLowerCase()),
      },
      children
    );
  };
  return {
    Command: ({ children, shouldFilter }: { children?: React.ReactNode; shouldFilter?: boolean }) =>
      ReactActual.createElement(
        'div',
        { 'data-command': 'true', 'data-should-filter': String(shouldFilter) },
        children
      ),
    CommandInput: ({
      value,
      onValueChange,
      placeholder,
      'aria-label': ariaLabel,
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      placeholder?: string;
      'aria-label'?: string;
    }) =>
      ReactActual.createElement('input', {
        type: 'text',
        'data-command-input': 'true',
        value,
        placeholder,
        'aria-label': ariaLabel,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
          onValueChange?.(event.target.value),
      }),
    CommandList: ReactActual.forwardRef(function CommandList(
      {
        children,
        onScroll,
        style,
      }: {
        children?: React.ReactNode;
        onScroll?: (event: React.UIEvent<HTMLDivElement>) => void;
        style?: React.CSSProperties;
      },
      ref: React.ForwardedRef<HTMLDivElement>
    ) {
      return ReactActual.createElement(
        'div',
        {
          ref,
          'data-command-list': 'true',
          onScroll,
          style,
          role: 'listbox',
        },
        children
      );
    }),
    CommandItem,
  };
});

const { RepositoryFilter } =
  jest.requireActual<typeof RepositoryFilterModule>('./RepositoryFilter');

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

type WindowWithEvent = Window & {
  Event: typeof Event;
  HTMLInputElement?: { prototype: HTMLInputElement };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:' },
      configurable: true,
    });
  }
  // linkedom does not expose oninput by default, which makes React treat input events as unsupported.
  Object.defineProperty(document, 'oninput', {
    value: null,
    configurable: true,
    writable: true,
  });
  const installed = {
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
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('repository filter test root missing');
  return {
    window: window as unknown as WindowWithEvent,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function makeRepositories(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    fullName: `org-${index}/repo-${index}`,
    name: `repo-${index}`,
    private: index % 2 === 0,
  }));
}

type FrameRequestCallback = (time: number) => void;

function installAnimationFrameQueue() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const globals = globalThis as typeof globalThis & {
    requestAnimationFrame?: (callback: FrameRequestCallback) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  const previousRequest = globals.requestAnimationFrame;
  const previousCancel = globals.cancelAnimationFrame;
  globals.requestAnimationFrame = callback => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  };
  globals.cancelAnimationFrame = id => {
    callbacks.delete(id);
  };
  return {
    pending: () => callbacks.size,
    flush: () => {
      const current = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of current) callback(0);
    },
    cleanup: () => {
      globals.requestAnimationFrame = previousRequest;
      globals.cancelAnimationFrame = previousCancel;
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string, window: WindowWithEvent) {
  const prototype = window.HTMLInputElement?.prototype ?? Object.getPrototypeOf(input);
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function click(element: Element, _window: WindowWithEvent) {
  (element as HTMLElement).click();
}

function repositoryItems(container: HTMLElement) {
  return [...container.querySelectorAll('[data-command-item][data-value]')].filter(
    item => item.getAttribute('data-value') !== '__all_repositories__'
  );
}

describe('RepositoryFilter', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;
  let window: WindowWithEvent;
  let frames: ReturnType<typeof installAnimationFrameQueue>;

  beforeEach(() => {
    const dom = installDom();
    window = dom.window;
    container = dom.container;
    cleanup = dom.cleanup;
    frames = installAnimationFrameQueue();
    (
      globalThis as typeof globalThis & { __repositoryFilterAllRowRenders?: number }
    ).__repositoryFilterAllRowRenders = 0;
    const { createRoot } = jest.requireActual<typeof ReactDOMClient>('react-dom/client');
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    frames.cleanup();
    cleanup?.();
    cleanup = undefined;
  });

  function render(element: React.ReactElement) {
    act(() => {
      root?.render(element);
    });
  }

  function openPopover() {
    const trigger = container.querySelector('[role="combobox"]');
    if (!trigger) throw new Error('trigger missing');
    act(() => {
      click(trigger, window);
    });
  }

  it('does not mount content or touch repositories while closed', () => {
    let reads = 0;
    const repositories = makeRepositories(50).map(repository => ({
      ...repository,
      get fullName() {
        reads += 1;
        return `org-${repository.id}/repo-${repository.id}`;
      },
    }));

    render(
      React.createElement(RepositoryFilter, {
        repositories,
        value: undefined,
        onValueChange: () => {},
      })
    );

    expect(container.querySelector('[data-command-input]')).toBeNull();
    expect(container.querySelectorAll('[data-command-item]')).toHaveLength(0);
    expect(reads).toBe(0);

    openPopover();

    expect(container.querySelector('[data-command-input]')).not.toBeNull();
    expect(reads).toBe(50);
  });

  it('bounds mounted rows for a 2,000-repository catalog', () => {
    const repositories = makeRepositories(2000);
    render(
      React.createElement(RepositoryFilter, {
        repositories,
        value: undefined,
        onValueChange: () => {},
      })
    );

    openPopover();

    expect(container.querySelector('[data-command]')?.getAttribute('data-should-filter')).toBe(
      'false'
    );
    const mounted = repositoryItems(container);
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThanOrEqual(20);
    expect(mounted.length).toBeLessThan(repositories.length);
    expect(mounted[0]?.getAttribute('data-value')).toBe('1:org-0/repo-0');
  });

  it('filters case-insensitively with multiple tokens over fullName only', () => {
    const repositories = [
      { id: 1, fullName: 'Kilo/API', name: 'API', private: false },
      { id: 2, fullName: 'Kilo/Web', name: 'Web', private: false },
      { id: 3, fullName: 'Acme/Docs', name: 'Docs', private: true },
    ];
    let fullNameReads = 0;
    const trackedRepositories = repositories.map(repository => ({
      ...repository,
      get fullName() {
        fullNameReads += 1;
        return repository.fullName;
      },
    }));

    render(
      React.createElement(RepositoryFilter, {
        repositories: trackedRepositories,
        value: undefined,
        onValueChange: () => {},
      })
    );

    openPopover();

    const input = container.querySelector('[data-command-input]') as HTMLInputElement;
    act(() => {
      setInputValue(input, 'kilo api', window);
    });

    expect(repositoryItems(container).map(item => item.getAttribute('data-value'))).toEqual([
      '1:Kilo/API',
    ]);
    expect(
      container.querySelector('[data-command-item][data-value="__all_repositories__"]')
    ).toBeNull();

    act(() => {
      setInputValue(input, 'platform', window);
    });

    expect(repositoryItems(container)).toHaveLength(0);
    expect(container.textContent).toContain('No repositories match your search');

    act(() => {
      setInputValue(input, 'kilo', window);
    });

    expect(
      container.querySelector('[data-command-item][data-value="__all_repositories__"]')
    ).toBeNull();
    expect(repositoryItems(container).map(item => item.getAttribute('data-value'))).toEqual([
      '1:Kilo/API',
      '2:Kilo/Web',
    ]);

    act(() => {
      setInputValue(input, 'all', window);
    });

    expect(
      container.querySelector('[data-command-item][data-value="__all_repositories__"]')
    ).not.toBeNull();
    // Indexing ran once on open; filtering and searching did not re-read fullName.
    expect(fullNameReads).toBe(3);
  });

  it('selects exact-case fullName even when the command item lowercases its argument', () => {
    const repositories = [
      { id: 1, fullName: 'Kilo/API', name: 'API', private: false },
      { id: 2, fullName: 'Kilo/API', name: 'API', private: false },
    ];
    const onValueChange = jest.fn<(value: string | undefined) => void>();

    render(
      React.createElement(RepositoryFilter, {
        repositories,
        value: undefined,
        onValueChange,
      })
    );

    openPopover();

    const items = repositoryItems(container);
    expect(items.map(item => item.getAttribute('data-value'))).toEqual([
      '1:Kilo/API',
      '2:Kilo/API',
    ]);

    act(() => {
      click(items[1]!, window);
    });

    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith('Kilo/API');
    expect(container.querySelector('[data-command-input]')).toBeNull();

    // Reopening resets search and scroll state after unmount.
    openPopover();
    expect(container.querySelectorAll('[data-command-item]')).toHaveLength(3);
  });

  it('keeps All repositories collision-safe and distinct from a repository named all', () => {
    const repositories = [{ id: 7, fullName: 'all', name: 'all', private: false }];
    const onValueChange = jest.fn<(value: string | undefined) => void>();

    render(
      React.createElement(RepositoryFilter, {
        repositories,
        value: 'all',
        onValueChange,
      })
    );

    openPopover();

    const allOption = container.querySelector(
      '[data-command-item][data-value="__all_repositories__"]'
    );
    const repositoryOption = container.querySelector('[data-command-item][data-value="7:all"]');
    expect(allOption).not.toBeNull();
    expect(repositoryOption).not.toBeNull();

    act(() => {
      click(allOption!, window);
    });
    expect(onValueChange).toHaveBeenLastCalledWith(undefined);

    openPopover();
    act(() => {
      click(container.querySelector('[data-command-item][data-value="7:all"]')!, window);
    });
    expect(onValueChange).toHaveBeenLastCalledWith('all');
  });

  it('coalesces scroll updates with requestAnimationFrame and skips unchanged windows', () => {
    const repositories = makeRepositories(2000);
    const globals = globalThis as typeof globalThis & {
      __repositoryFilterAllRowRenders?: number;
    };

    render(
      React.createElement(RepositoryFilter, {
        repositories,
        value: undefined,
        onValueChange: () => {},
      })
    );

    openPopover();

    const list = container.querySelector('[data-command-list]') as HTMLElement;
    Object.defineProperty(list, 'scrollTop', { value: 0, writable: true, configurable: true });
    const rendersAfterOpen = globals.__repositoryFilterAllRowRenders ?? 0;

    act(() => {
      list.scrollTop = 3200;
      list.dispatchEvent(new window.Event('scroll', { bubbles: true }));
      list.scrollTop = 3264;
      list.dispatchEvent(new window.Event('scroll', { bubbles: true }));
    });

    expect(frames.pending()).toBe(1);
    expect(globals.__repositoryFilterAllRowRenders).toBe(rendersAfterOpen);

    act(() => {
      frames.flush();
    });

    expect(globals.__repositoryFilterAllRowRenders).toBe(rendersAfterOpen + 1);
    const itemsAfterScroll = repositoryItems(container);
    expect(itemsAfterScroll.map(item => item.getAttribute('data-value'))).toEqual(
      Array.from({ length: 19 }, (_, index) => {
        const repositoryId = 97 + index;
        return `${repositoryId}:org-${repositoryId - 1}/repo-${repositoryId - 1}`;
      })
    );
    expect((itemsAfterScroll[0] as HTMLElement).style.top).toBe('3104px');
    expect((itemsAfterScroll[18] as HTMLElement).style.top).toBe('3680px');
    expect(
      (container.querySelector('[data-command-list] > div') as HTMLElement | null)?.style.height
    ).toBe('64032px');

    // Scrolling within the same mounted window range does not trigger a render.
    act(() => {
      list.scrollTop = 3265;
      list.dispatchEvent(new window.Event('scroll', { bubbles: true }));
    });
    expect(frames.pending()).toBe(1);
    act(() => {
      frames.flush();
    });
    expect(globals.__repositoryFilterAllRowRenders).toBe(rendersAfterOpen + 1);
  });

  it('clamps the stored scroll position when repositories shrink and keeps the list visible after it grows again', () => {
    const repositories = makeRepositories(2000);
    const renderFilter = (nextRepositories: ReturnType<typeof makeRepositories>) =>
      render(
        React.createElement(RepositoryFilter, {
          repositories: nextRepositories,
          value: undefined,
          onValueChange: () => {},
        })
      );

    renderFilter(repositories);
    openPopover();

    const list = container.querySelector('[data-command-list]') as HTMLElement;
    Object.defineProperty(list, 'scrollTop', { value: 0, writable: true, configurable: true });
    act(() => {
      list.scrollTop = 3264;
      list.dispatchEvent(new window.Event('scroll', { bubbles: true }));
    });
    act(() => {
      frames.flush();
    });
    expect(repositoryItems(container)[0]?.getAttribute('data-value')).toBe('97:org-96/repo-96');

    // The browser clamps the DOM scroll position when the content shrinks without
    // requiring a scroll event; the stored position must follow so a later growth
    // does not mount rows far away from the visible viewport.
    renderFilter(makeRepositories(10));
    expect(list.scrollTop).toBe(96);

    renderFilter(makeRepositories(2000));
    const itemsAfterGrowth = repositoryItems(container);
    expect(itemsAfterGrowth[0]?.getAttribute('data-value')).toBe('1:org-0/repo-0');
    expect(list.scrollTop).toBe(96);
  });

  it('unmounts content and cancels pending animation frames when loading starts or an option is selected', () => {
    const repositories = makeRepositories(500);
    const onValueChange = jest.fn<(value: string | undefined) => void>();
    const renderFilter = (isLoading: boolean) =>
      render(
        React.createElement(RepositoryFilter, {
          repositories,
          value: undefined,
          onValueChange,
          isLoading,
        })
      );

    renderFilter(false);
    openPopover();

    const list = container.querySelector('[data-command-list]') as HTMLElement;
    Object.defineProperty(list, 'scrollTop', { value: 0, writable: true, configurable: true });
    act(() => {
      list.scrollTop = 1600;
      list.dispatchEvent(new window.Event('scroll', { bubbles: true }));
    });
    expect(frames.pending()).toBe(1);

    renderFilter(true);

    expect(container.querySelector('[data-command-input]')).toBeNull();
    expect(frames.pending()).toBe(0);
    const trigger = container.querySelector('[role="combobox"]') as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      click(trigger, window);
    });
    expect(container.querySelector('[data-command-input]')).toBeNull();
  });

  it('preserves trigger accessibility contract', () => {
    const repositories = makeRepositories(3);
    const onValueChange = jest.fn<(value: string | undefined) => void>();

    render(
      React.createElement(RepositoryFilter, {
        repositories,
        value: 'org-0/repo-0',
        onValueChange,
      })
    );

    let trigger = container.querySelector('[role="combobox"]') as HTMLButtonElement;
    expect(trigger.getAttribute('aria-label')).toBe('Filter by repository');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.disabled).toBe(false);
    expect(trigger.textContent).toContain('org-0/repo-0');

    render(
      React.createElement(RepositoryFilter, {
        repositories,
        value: undefined,
        onValueChange,
        id: 'repository-filter-id',
      })
    );

    trigger = container.querySelector('[role="combobox"]') as HTMLButtonElement;
    expect(trigger.id).toBe('repository-filter-id');
    expect(trigger.getAttribute('aria-label')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    openPopover();
    trigger = container.querySelector('[role="combobox"]') as HTMLButtonElement;
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });
});
