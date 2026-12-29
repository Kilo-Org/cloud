import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root, createRoot as CreateRoot } from 'react-dom/client';
import type {
  RepositoryOverrideCardState,
  RepositoryOverrideSection as RepositoryOverrideSectionComponent,
} from './RepositoryOverrideCards';
import type { RepositoryModelOverrideValue } from './repository-override-cards';
import type { RepositoryId } from '@/lib/code-reviews/core/repository-id';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const renderCounts = new Map<string, number>();
let addButtonRenderCount = 0;
let commandRenderCount = 0;

function count(key: string) {
  renderCounts.set(key, (renderCounts.get(key) ?? 0) + 1);
}

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, ...props }: Record<string, unknown> & { children?: React.ReactNode }) =>
    createElement('span', props, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: Record<string, unknown> & { children?: React.ReactNode }) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: Record<string, unknown> & { children?: React.ReactNode }) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/switch', () => ({
  Switch: ({
    id,
    checked,
    disabled,
    onCheckedChange,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) =>
    createElement('button', {
      type: 'button',
      id,
      disabled,
      'data-checked': String(checked),
      onClick: () => onCheckedChange?.(!checked),
    }),
}));

jest.mock('@/components/ui/select', () => {
  const Container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Select: ({
      children,
      value,
      disabled,
      onValueChange,
    }: {
      children?: React.ReactNode;
      value?: string;
      disabled?: boolean;
      onValueChange?: (value: string) => void;
    }) =>
      createElement(
        'div',
        { 'data-testid': `select-${value}`, 'data-disabled': String(disabled) },
        children,
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': `select-change-${value}`,
            disabled,
            onClick: () => onValueChange?.(value === '__default__' ? 'high' : '__default__'),
          },
          'change'
        )
      ),
    SelectContent: Container,
    SelectItem: Container,
    SelectTrigger: Container,
    SelectValue: Container,
  };
});

jest.mock('@/components/ui/popover', () => {
  const PopoverContext = React.createContext<{
    open: boolean;
    setOpen: (open: boolean) => void;
  }>({ open: false, setOpen: () => {} });
  return {
    Popover: ({
      children,
      open = false,
      onOpenChange,
    }: {
      children?: React.ReactNode;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) => {
      addButtonRenderCount += 1;
      return createElement(
        PopoverContext.Provider,
        { value: { open, setOpen: next => onOpenChange?.(next) } },
        children
      );
    },
    PopoverContent: ({ children }: { children?: React.ReactNode }) =>
      createElement('div', { 'data-testid': 'popover-content' }, children),
    PopoverTrigger: ({ children, asChild }: { children?: React.ReactNode; asChild?: boolean }) => {
      const context = React.useContext(PopoverContext);
      if (asChild && React.isValidElement<{ onClick?: () => void }>(children)) {
        return React.cloneElement(children, {
          onClick: () => {
            children.props.onClick?.();
            context.setOpen(!context.open);
          },
        });
      }
      return createElement(
        'button',
        { type: 'button', onClick: () => context.setOpen(!context.open) },
        children
      );
    },
  };
});

jest.mock('@/components/ui/command', () => {
  const Container = ({
    children,
    ...props
  }: Record<string, unknown> & { children?: React.ReactNode }) =>
    createElement('div', props, children);
  const CommandList = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    ({ children, ...props }, ref) =>
      createElement('div', { 'data-testid': 'command-list', ...props, ref }, children)
  );
  const CommandInput = ({
    placeholder,
    value,
    onValueChange,
  }: {
    placeholder?: string;
    value?: string;
    onValueChange?: (value: string) => void;
  }) => {
    const [internalValue, setInternalValue] = React.useState(value ?? '');
    return createElement('input', {
      'data-testid': 'command-input',
      placeholder,
      value: value ?? internalValue,
      onInput: (event: React.ChangeEvent<HTMLInputElement>) => {
        const nextValue = event.currentTarget.value;
        if (value === undefined) setInternalValue(nextValue);
        onValueChange?.(nextValue);
      },
    });
  };
  return {
    Command: ({
      children,
      shouldFilter,
    }: {
      children?: React.ReactNode;
      shouldFilter?: boolean;
    }) => {
      commandRenderCount += 1;
      return createElement(
        'div',
        { 'data-testid': 'command', 'data-should-filter': String(shouldFilter) },
        children
      );
    },
    CommandEmpty: Container,
    CommandGroup: Container,
    CommandInput,
    CommandItem: ({
      children,
      value,
      onSelect,
      ...props
    }: Record<string, unknown> & {
      children?: React.ReactNode;
      value?: string;
      onSelect?: (value: string) => void;
    }) =>
      createElement(
        'div',
        {
          role: 'option',
          'data-value': value,
          ...props,
          onClick: () => onSelect?.(value ?? ''),
        },
        children
      ),
    CommandList,
  };
});

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({
    value,
    disabled,
    onValueChange,
  }: {
    value: string;
    disabled?: boolean;
    onValueChange: (value: string) => void;
  }) => {
    count(`model:${value}`);
    return createElement(
      'button',
      {
        type: 'button',
        disabled,
        'data-testid': `model-${value}`,
        onClick: () => onValueChange(`${value}-next`),
      },
      value
    );
  },
}));

jest.mock('./BranchExclusions', () => ({
  RepositorySkipBranchesEditor: ({
    branches,
    disabled,
    onBranchesChange,
  }: {
    branches: string[];
    disabled?: boolean;
    onBranchesChange: (branches: string[]) => void;
  }) => {
    const key = branches.join(',');
    count(`branches:${key}`);
    return createElement(
      'div',
      null,
      createElement(
        'button',
        {
          type: 'button',
          disabled,
          'data-testid': `add-branch-${key}`,
          onClick: () => onBranchesChange([...branches, 'release']),
        },
        'add'
      ),
      createElement(
        'button',
        {
          type: 'button',
          disabled,
          'data-testid': `clear-branches-${key}`,
          onClick: () => onBranchesChange([]),
        },
        'clear'
      )
    );
  },
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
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
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('RepositoryOverrideCards test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

async function flush(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

type SectionComponent = typeof RepositoryOverrideSectionComponent;

let RepositoryOverrideSection: SectionComponent;
let createRoot: typeof CreateRoot;

beforeAll(async () => {
  const dom = installDom();
  try {
    const reactDom = await import('react-dom/client');
    createRoot = reactDom.createRoot;
    ({ RepositoryOverrideSection } = await import('./RepositoryOverrideCards'));
  } finally {
    dom.cleanup();
  }
});

const repositories = [
  { id: 1, full_name: 'acme/a' },
  { id: 2, full_name: 'acme/b' },
  { id: 3, full_name: 'acme/c' },
];

const models = [
  { id: 'model-a', name: 'Model A', variants: ['high'] },
  { id: 'model-b', name: 'Model B', variants: [] },
  { id: 'model-c', name: 'Model C', variants: [] },
];

function card(
  repositoryId: number,
  repoFullName: string,
  modelSlug: string,
  branches: string[]
): RepositoryOverrideCardState {
  return {
    repositoryId,
    repoFullName,
    availability: 'available',
    inScope: true,
    override: { repoFullName, modelSlug, thinkingEffort: null },
    branches,
    councilEnabled: true,
  };
}

const initialCards = [
  card(1, 'acme/a', 'model-a', ['a']),
  card(2, 'acme/b', 'model-b', ['b']),
  card(3, 'acme/c', 'model-c', ['c']),
];

type AddHandler = (repository: { id: RepositoryId; full_name: string }) => void;
type RemoveHandler = (repositoryId: RepositoryId) => void;
type OverrideHandler = (
  repositoryId: RepositoryId,
  value: RepositoryModelOverrideValue | null
) => void;
type BranchesHandler = (
  repositoryId: RepositoryId,
  repoFullName: string,
  branches: string[]
) => void;
type CouncilHandler = (repositoryId: RepositoryId, enabled: boolean) => void;

function baseProps() {
  return {
    cards: initialCards,
    repositories,
    inheritedModelSlug: 'model-a',
    inheritedThinkingEffort: null,
    models,
    isLoadingModels: false,
    councilAvailable: true,
    disabled: false,
    onAddRepository: jest.fn<AddHandler>(),
    onRemoveRepository: jest.fn<RemoveHandler>(),
    onOverrideChange: jest.fn<OverrideHandler>(),
    onBranchesChange: jest.fn<BranchesHandler>(),
    onCouncilChange: jest.fn<CouncilHandler>(),
  };
}

type SectionProps = React.ComponentProps<SectionComponent>;

function makeProps(overrides: Partial<ReturnType<typeof baseProps>> = {}) {
  return Object.assign(baseProps(), overrides);
}

function snapshot(keys: string[]) {
  return keys.map(key => renderCounts.get(key) ?? 0);
}

describe('RepositoryOverrideSection', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    renderCounts.clear();
    addButtonRenderCount = 0;
    commandRenderCount = 0;
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  async function render(props: SectionProps) {
    await act(async () => {
      root?.render(createElement(RepositoryOverrideSection, props));
    });
    await flush();
  }

  function click(testIdOrSelector: string) {
    const element = testIdOrSelector.startsWith('[')
      ? container.querySelector<HTMLElement>(testIdOrSelector)
      : container.querySelector<HTMLElement>(`[data-testid="${testIdOrSelector}"]`);
    if (!element) throw new Error(`Element not found: ${testIdOrSelector}`);
    element.dispatchEvent(new Event('click', { bubbles: true }));
  }

  function buttonWithText(text: string) {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      candidate => candidate.textContent?.includes(text)
    );
    if (!button) throw new Error(`Button not found: ${text}`);
    return button;
  }

  async function toggleAddPicker() {
    await act(async () => {
      buttonWithText('Add repository override').dispatchEvent(
        new Event('click', { bubbles: true })
      );
    });
    await flush();
  }

  function optionTexts() {
    return Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).map(
      option => option.textContent?.trim() ?? ''
    );
  }

  async function scrollListTo(list: HTMLElement, top: number) {
    await act(async () => {
      list.scrollTop = top;
      list.dispatchEvent(new Event('scroll'));
    });
    await flush();
  }

  async function typeInto(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter not found');
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
  }

  it('skips unchanged cards on section rerender and updates only the changed card', async () => {
    const props = makeProps();
    await render(props);

    const cardKeys = [
      'model:model-a',
      'branches:a',
      'model:model-b',
      'branches:b',
      'model:model-c',
      'branches:c',
    ];
    const initial = snapshot(cardKeys);
    expect(initial).toEqual([1, 1, 1, 1, 1, 1]);

    // Real callers rebuild every card object when a setting changes, so equal
    // values with fresh object identities must still skip.
    const rebuild = (entry: RepositoryOverrideCardState): RepositoryOverrideCardState => ({
      ...entry,
      override: entry.override ? { ...entry.override } : null,
      branches: [...entry.branches],
    });
    const rebuiltCards = initialCards.map(rebuild);
    await render({
      ...props,
      cards: rebuiltCards,
      repositories: [...repositories, { id: 9, full_name: 'acme/z' }],
    });
    expect(snapshot(cardKeys)).toEqual(initial);

    // Replacing one card rerenders only that card's subtree even though every
    // other card was rebuilt with a new object identity.
    const updatedCards = [
      rebuild(initialCards[0]),
      card(2, 'acme/b', 'model-b2', ['b']),
      rebuild(initialCards[2]),
    ];
    await render({ ...props, cards: updatedCards });
    expect(snapshot(cardKeys)).toEqual([1, 1, 1, 2, 1, 1]);
    expect(renderCounts.get('model:model-b2')).toBe(1);

    // A branches edit updates only the edited card when the entry count is unchanged.
    const branchUpdatedCards = [
      card(1, 'acme/a', 'model-a', ['a', 'release']),
      rebuild(updatedCards[1]),
      rebuild(updatedCards[2]),
    ];
    await render({ ...props, cards: branchUpdatedCards });
    expect(renderCounts.get('model:model-a')).toBe(2);
    expect(renderCounts.get('model:model-b2')).toBe(1);
    expect(renderCounts.get('model:model-c')).toBe(1);
    expect(renderCounts.get('model:model-b')).toBe(1);
    expect(renderCounts.get('branches:a,release')).toBe(1);
    expect(renderCounts.get('branches:b')).toBe(2);
  });

  it('skips re-executing the section when its props are unchanged', async () => {
    const props = makeProps();
    await render(props);
    const initialAddRenders = addButtonRenderCount;
    expect(initialAddRenders).toBeGreaterThan(0);

    await render({ ...props });
    expect(addButtonRenderCount).toBe(initialAddRenders);
  });

  it('mounts bounded card bodies only for intersecting slots and keeps them mounted', async () => {
    const manyCards = Array.from({ length: 60 }, (_, index) =>
      card(index + 100, `acme/repo-${String(index).padStart(3, '0')}`, 'model-a', [])
    );
    type MockObserver = {
      callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void;
      targets: Element[];
      rootMargin: string;
      disconnected: boolean;
    };
    const observers: MockObserver[] = [];
    const globals = globalThis as typeof globalThis & {
      IntersectionObserver?: typeof IntersectionObserver;
    };
    const previousObserver = globals.IntersectionObserver;
    class MockIntersectionObserver {
      callback: MockObserver['callback'];
      rootMargin: string;
      targets: Element[] = [];
      disconnected = false;
      root = null;
      thresholds = [];

      constructor(callback: MockObserver['callback'], options?: IntersectionObserverInit) {
        this.callback = callback;
        this.rootMargin = options?.rootMargin ?? '';
        observers.push(this as unknown as MockObserver);
      }

      observe(target: Element) {
        this.targets.push(target);
      }

      unobserve() {}

      disconnect() {
        this.disconnected = true;
      }

      takeRecords() {
        return [];
      }
    }
    globals.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    try {
      await render(makeProps({ cards: manyCards }));

      expect(observers).toHaveLength(manyCards.length);
      const overscan = Number.parseInt(observers[0]?.rootMargin ?? '', 10);
      expect(overscan).toBeGreaterThan(0);
      expect(overscan).toBeLessThanOrEqual(1_000);
      const renderedCards = () => container.querySelectorAll('[data-repository-override-card]');
      const renderedPlaceholders = () =>
        container.querySelectorAll<HTMLElement>('[data-repository-override-placeholder]');
      expect(renderedCards()).toHaveLength(0);
      const placeholders = renderedPlaceholders();
      expect(placeholders).toHaveLength(manyCards.length);
      expect(placeholders[0]?.style.minHeight).not.toBe('');
      expect(renderCounts.size).toBe(0);

      await act(async () => {
        observers
          .slice(0, 2)
          .forEach(observer =>
            observer.callback([{ isIntersecting: true, target: observer.targets[0] as Element }])
          );
      });
      await flush();

      expect(renderedCards()).toHaveLength(2);
      expect(renderedPlaceholders()).toHaveLength(manyCards.length - 2);
      expect(renderCounts.get('model:model-a')).toBe(2);
      expect(observers.slice(0, 2).every(observer => observer.disconnected)).toBe(true);

      const updatedCards = manyCards.map((entry, index) =>
        index === 1 ? card(101, 'acme/repo-001', 'model-b', []) : entry
      );
      await render(makeProps({ cards: updatedCards }));
      expect(renderedCards()).toHaveLength(2);
      expect(renderCounts.get('model:model-b')).toBe(1);

      await act(async () => {
        const observer = observers[2];
        if (!observer) throw new Error('Third observer missing');
        observer.callback([{ isIntersecting: false, target: observer.targets[0] as Element }]);
      });
      await flush();
      expect(renderedCards()).toHaveLength(2);

      await act(async () => {
        const observer = observers[30];
        if (!observer) throw new Error('Offscreen observer missing');
        observer.callback([{ isIntersecting: true, target: observer.targets[0] as Element }]);
      });
      await flush();
      expect(renderedCards()).toHaveLength(3);
    } finally {
      if (previousObserver === undefined) {
        delete (globals as { IntersectionObserver?: typeof IntersectionObserver })
          .IntersectionObserver;
      } else {
        globals.IntersectionObserver = previousObserver;
      }
    }
  });

  it('keeps offscreen placeholders focusable and searchable by repository name', async () => {
    const manyCards = Array.from({ length: 12 }, (_, index) =>
      card(index + 100, `acme/repo-${String(index).padStart(3, '0')}`, 'model-a', [])
    );
    const globals = globalThis as typeof globalThis & {
      IntersectionObserver?: typeof IntersectionObserver;
    };
    const previousObserver = globals.IntersectionObserver;
    class MockIntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    globals.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;
    const focusCalls: Element[] = [];
    const elementPrototype = (globalThis as typeof globalThis & { HTMLElement: typeof HTMLElement })
      .HTMLElement.prototype;
    const originalFocus = elementPrototype.focus;
    elementPrototype.focus = function focus(this: HTMLElement) {
      focusCalls.push(this);
    };

    try {
      await render(makeProps({ cards: manyCards }));

      const placeholder = container.querySelector<HTMLElement>(
        '[data-repository-override-placeholder="n:100"]'
      );
      expect(placeholder?.textContent).toContain('acme/repo-000');
      const trigger = placeholder?.querySelector<HTMLButtonElement>('button');
      expect(trigger?.getAttribute('aria-label')).toContain('acme/repo-000');

      if (!trigger) throw new Error('Placeholder focus trigger missing');
      await act(async () => {
        trigger.dispatchEvent(new Event('focusin', { bubbles: true }));
      });
      await flush();

      expect(container.querySelectorAll('[data-repository-override-card]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-repository-override-placeholder]')).toHaveLength(
        manyCards.length - 1
      );
      const mountedCard = container.querySelector<HTMLElement>('[data-repository-override-card]');
      expect(mountedCard?.getAttribute('tabindex')).toBe('-1');
      expect(focusCalls).toContain(mountedCard);
      expect(renderCounts.get('model:model-a')).toBe(1);
    } finally {
      elementPrototype.focus = originalFocus;
      if (previousObserver === undefined) {
        delete (globals as { IntersectionObserver?: typeof IntersectionObserver })
          .IntersectionObserver;
      } else {
        globals.IntersectionObserver = previousObserver;
      }
    }
  });

  it('does not rerender the picker command on scrolls within the mounted window', async () => {
    const manyRepositories = Array.from({ length: 300 }, (_, index) => ({
      id: index + 100,
      full_name: `acme/repo-${String(index).padStart(3, '0')}`,
    }));
    await render(makeProps({ cards: [], repositories: manyRepositories }));
    await toggleAddPicker();

    const initialCommandRenders = commandRenderCount;
    expect(initialCommandRenders).toBe(1);
    const list = container.querySelector<HTMLElement>('[data-testid="command-list"]');
    if (!list) throw new Error('Command list missing');
    const initialOptions = optionTexts();

    await scrollListTo(list, 22);
    expect(commandRenderCount).toBe(initialCommandRenders);
    expect(optionTexts()).toEqual(initialOptions);

    await scrollListTo(list, 440);
    expect(commandRenderCount).toBe(initialCommandRenders + 1);
    expect(optionTexts()[0]).toBe(manyRepositories[6]?.full_name);

    await scrollListTo(list, 460);
    expect(commandRenderCount).toBe(initialCommandRenders + 1);
  });

  it('recomputes the mounted picker window when repositories change while open', async () => {
    const manyRepositories = Array.from({ length: 200 }, (_, index) => ({
      id: index + 100,
      full_name: `acme/repo-${String(index).padStart(3, '0')}`,
    }));
    await render(makeProps({ cards: [], repositories: manyRepositories }));
    await toggleAddPicker();

    const list = container.querySelector<HTMLElement>('[data-testid="command-list"]');
    if (!list) throw new Error('Command list missing');
    await scrollListTo(list, 1_000_000);
    expect(optionTexts()).toContain(manyRepositories[199]?.full_name);

    const replacement = Array.from({ length: 30 }, (_, index) => ({
      id: index + 500,
      full_name: `acme/replacement-${String(index).padStart(3, '0')}`,
    }));
    await render(makeProps({ cards: [], repositories: replacement }));

    const options = optionTexts();
    expect(options).toContain(replacement[29]?.full_name);
    expect(options).not.toContain(manyRepositories[199]?.full_name);
  });

  it('does not render the picker command until the popover opens', async () => {
    const manyRepositories = Array.from({ length: 200 }, (_, index) => ({
      id: index + 100,
      full_name: `acme/repo-${String(index).padStart(3, '0')}`,
    }));
    const props = makeProps({ cards: [], repositories: manyRepositories });
    await render(props);

    expect(container.querySelector('[data-testid="command"]')).toBeNull();
    expect(optionTexts()).toHaveLength(0);
    expect(commandRenderCount).toBe(0);
  });

  it('mounts a bounded option window and reaches the last repository by scrolling', async () => {
    const manyRepositories = Array.from({ length: 300 }, (_, index) => ({
      id: index + 100,
      full_name: `acme/repo-${String(index).padStart(3, '0')}`,
    }));
    const props = makeProps({ cards: [], repositories: manyRepositories });
    await render(props);
    await toggleAddPicker();

    const command = container.querySelector('[data-testid="command"]');
    expect(command?.getAttribute('data-should-filter')).toBe('false');
    const initialOptions = optionTexts();
    expect(initialOptions.length).toBeGreaterThan(0);
    expect(initialOptions.length).toBeLessThanOrEqual(20);
    expect(initialOptions[0]).toBe(manyRepositories[0]?.full_name);

    const list = container.querySelector<HTMLElement>('[data-testid="command-list"]');
    if (!list) throw new Error('Command list missing');
    await scrollListTo(list, 1_000_000);

    const endOptions = optionTexts();
    expect(endOptions.length).toBeGreaterThan(0);
    expect(endOptions.length).toBeLessThanOrEqual(20);
    expect(endOptions).toContain(manyRepositories[manyRepositories.length - 1]?.full_name);
    expect(endOptions).not.toContain(manyRepositories[0]?.full_name);
  });

  it('filters the full repository list case-insensitively and resets on reopen', async () => {
    const manyRepositories = Array.from({ length: 200 }, (_, index) => ({
      id: index + 100,
      full_name: `acme/repo-${String(index).padStart(3, '0')}`,
    }));
    const onAddRepository = jest.fn<AddHandler>();
    const props = makeProps({
      cards: [],
      repositories: manyRepositories,
      onAddRepository,
    });
    await render(props);
    await toggleAddPicker();

    const list = container.querySelector<HTMLElement>('[data-testid="command-list"]');
    if (!list) throw new Error('Command list missing');
    await scrollListTo(list, 1_000_000);

    const input = container.querySelector<HTMLInputElement>('[data-testid="command-input"]');
    if (!input) throw new Error('Command input missing');
    await typeInto(input, 'REPO-199');
    expect(optionTexts()).toEqual([manyRepositories[199]?.full_name]);
    expect(list.scrollTop).toBe(0);

    await typeInto(input, 'missing-repository-xyz');
    expect(optionTexts()).toHaveLength(0);
    expect(container.textContent).toContain('No repositories match your search');

    await typeInto(input, 'ACME/REPO-199');
    const option = container.querySelector<HTMLElement>('[role="option"]');
    if (!option) throw new Error('Filtered repository option missing');
    await act(async () => {
      option.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(onAddRepository).toHaveBeenLastCalledWith(manyRepositories[199]);
    expect(container.querySelector('[data-testid="command"]')).toBeNull();

    await toggleAddPicker();
    const reopenedInput = container.querySelector<HTMLInputElement>(
      '[data-testid="command-input"]'
    );
    expect(reopenedInput?.value).toBe('');
    expect(optionTexts()).toContain(manyRepositories[0]?.full_name);
  });

  it('disables the trigger and unmounts the picker when disabled or out of options', async () => {
    const manyRepositories = Array.from({ length: 50 }, (_, index) => ({
      id: index + 100,
      full_name: `acme/repo-${String(index).padStart(3, '0')}`,
    }));
    await render(makeProps({ cards: [], repositories: manyRepositories }));
    await toggleAddPicker();
    expect(container.querySelector('[data-testid="command"]')).not.toBeNull();

    await render(makeProps({ cards: [], repositories: manyRepositories, disabled: true }));
    expect(buttonWithText('Add repository override').disabled).toBe(true);
    expect(container.querySelector('[data-testid="command"]')).toBeNull();

    // Clearing `disabled` must not silently reopen the popover without a click.
    await render(makeProps({ cards: [], repositories: manyRepositories }));
    expect(buttonWithText('Add repository override').disabled).toBe(false);
    expect(container.querySelector('[data-testid="command"]')).toBeNull();

    await toggleAddPicker();
    expect(container.querySelector('[data-testid="command"]')).not.toBeNull();

    await render(makeProps());
    expect(buttonWithText('Add repository override').disabled).toBe(true);
    expect(container.querySelector('[data-testid="command"]')).toBeNull();

    // Exhausting options also clears the open state, so returning options do not reopen it.
    await render(makeProps({ cards: [], repositories: manyRepositories }));
    expect(buttonWithText('Add repository override').disabled).toBe(false);
    expect(container.querySelector('[data-testid="command"]')).toBeNull();
  });

  it('truncates long repository names inside the fixed-height option row', async () => {
    const longName = `owner/${'very-long-repository-name-'.repeat(8)}end`;
    await render(makeProps({ cards: [], repositories: [{ id: 999, full_name: longName }] }));
    await toggleAddPicker();

    const option = container.querySelector<HTMLElement>('[role="option"]');
    if (!option) throw new Error('Repository option missing');
    const label = option.querySelector<HTMLElement>('span.truncate');
    expect(label?.textContent).toBe(longName);
    expect(label?.getAttribute('title')).toBe(longName);
  });

  it('passes the exact repository and updated values to keyed handlers', async () => {
    const props = makeProps({ cards: [initialCards[0]] });
    await render(props);

    await act(async () => click('model-model-a'));
    expect(props.onOverrideChange).toHaveBeenLastCalledWith(1, {
      repoFullName: 'acme/a',
      modelSlug: 'model-a-next',
      thinkingEffort: null,
    });

    await act(async () => click('select-change-__default__'));
    expect(props.onOverrideChange).toHaveBeenLastCalledWith(1, {
      repoFullName: 'acme/a',
      modelSlug: 'model-a',
      thinkingEffort: 'high',
    });

    await act(async () => click('add-branch-a'));
    expect(props.onBranchesChange).toHaveBeenLastCalledWith(1, 'acme/a', ['a', 'release']);

    await act(async () => click('clear-branches-a'));
    expect(props.onBranchesChange).toHaveBeenLastCalledWith(1, 'acme/a', []);

    await act(async () => click('[id="council-n:1"]'));
    expect(props.onCouncilChange).toHaveBeenLastCalledWith(1, false);

    await act(async () => click('[aria-label="Remove per-repository settings for acme/a"]'));
    expect(props.onRemoveRepository).toHaveBeenLastCalledWith(1);
  });
});
