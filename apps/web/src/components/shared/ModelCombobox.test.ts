import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import * as React from 'react';
import type * as ReactModule from 'react';
import type { Root } from 'react-dom/client';
import { ModelCombobox, type ModelOption } from './ModelCombobox';

jest.mock('@/components/shared/usePreferredModels', () => ({
  usePreferredModels: () => [],
}));

jest.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelFavorites: () => ({
    favorites: [],
    favoritesError: null,
    refetchFavorites: jest.fn(),
    addFavorite: jest.fn(),
    removeFavorite: jest.fn(),
  }),
}));

jest.mock('@/components/ui/label', () => {
  const ActualReact = jest.requireActual<typeof ReactModule>('react');
  return {
    Label: ({ children }: { children?: ReactModule.ReactNode }) =>
      ActualReact.createElement('label', null, children),
  };
});

jest.mock('@/components/ui/skeleton', () => {
  const ActualReact = jest.requireActual<typeof ReactModule>('react');
  return {
    Skeleton: (props: Record<string, unknown>) =>
      ActualReact.createElement('div', { ...props, 'data-skeleton': 'true' }),
  };
});

jest.mock('@/components/ui/button', () => {
  const ActualReact = jest.requireActual<typeof ReactModule>('react');
  return {
    Button: ActualReact.forwardRef((props: Record<string, unknown>, ref: unknown) =>
      ActualReact.createElement('button', { ...props, ref })
    ),
  };
});

jest.mock('@/components/ui/popover', () => {
  const ActualReact = jest.requireActual<typeof ReactModule>('react');
  const PopoverContext = ActualReact.createContext({
    open: false,
    setOpen: (_next: boolean) => {},
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactModule.ReactNode;
    }) =>
      ActualReact.createElement(
        PopoverContext.Provider,
        { value: { open, setOpen: (next: boolean) => onOpenChange?.(next) } },
        children
      ),
    PopoverTrigger: ({
      children,
    }: {
      children: { props: Record<string, unknown>; type: unknown };
    }) => {
      const { open, setOpen } = ActualReact.useContext(PopoverContext);
      return ActualReact.cloneElement(children as never, {
        onClick: (event: { defaultPrevented?: boolean }) => {
          const onClick = children.props.onClick as
            | ((event: { defaultPrevented?: boolean }) => void)
            | undefined;
          onClick?.(event);
          if (!event.defaultPrevented) setOpen(!open);
        },
      });
    },
    PopoverContent: ({ children }: { children?: ReactModule.ReactNode }) => {
      const { open } = ActualReact.useContext(PopoverContext);
      return open
        ? ActualReact.createElement('div', { 'data-testid': 'popover-content' }, children)
        : null;
    },
  };
});

jest.mock('@/components/ui/command', () => {
  const ActualReact = jest.requireActual<typeof ReactModule>('react');
  return {
    Command: ({ children }: { children?: ReactModule.ReactNode }) =>
      ActualReact.createElement('div', { 'data-testid': 'command' }, children),
    CommandInput: ({
      placeholder,
      onValueChange,
    }: {
      placeholder?: string;
      onValueChange?: (value: string) => void;
    }) =>
      ActualReact.createElement('input', {
        placeholder,
        onChange: (event: { target: { value: string } }) => onValueChange?.(event.target.value),
      }),
    CommandList: ActualReact.forwardRef(
      ({ children }: { children?: ReactModule.ReactNode }, ref: unknown) =>
        ActualReact.createElement('div', { ref, 'data-testid': 'command-list' }, children)
    ),
    CommandGroup: ({ children }: { children?: ReactModule.ReactNode }) =>
      ActualReact.createElement('div', null, children),
    CommandItem: ({
      children,
      onSelect,
      disabled,
    }: {
      children?: ReactModule.ReactNode;
      onSelect?: (value: unknown) => void;
      disabled?: boolean;
    }) =>
      ActualReact.createElement(
        'button',
        { type: 'button', disabled, onClick: () => onSelect?.(null) },
        children
      ),
  };
});

jest.mock('@/components/ui/tooltip', () => {
  const ActualReact = jest.requireActual<typeof ReactModule>('react');
  return {
    Tooltip: ({ children }: { children?: ReactModule.ReactNode }) =>
      ActualReact.createElement(ActualReact.Fragment, null, children),
    TooltipTrigger: ({ children }: { children?: ReactModule.ReactNode }) =>
      ActualReact.createElement(ActualReact.Fragment, null, children),
    TooltipContent: ({ children }: { children?: ReactModule.ReactNode }) =>
      ActualReact.createElement(ActualReact.Fragment, null, children),
  };
});

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const MODELS: ModelOption[] = [{ id: 'example/model', name: 'Example model' }];

describe('ModelCombobox deferred loading', () => {
  let root: Root;
  let container: HTMLElement;
  let restoreGlobals: () => void;

  beforeEach(async () => {
    jest.clearAllMocks();
    const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
    document.oninput = null;
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    restoreGlobals = () => void Object.assign(globalThis, previous);
    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    React.act(() => root.unmount());
    restoreGlobals();
  });

  function render(element: React.ReactElement) {
    React.act(() => root.render(element));
  }

  it('keeps a deferred picker interactive while loading and shows loading text in the popover', () => {
    const onLoadModels = jest.fn();
    render(
      React.createElement(ModelCombobox, {
        models: [],
        value: undefined,
        onValueChange: jest.fn(),
        isLoading: true,
        onLoadModels,
        variant: 'compact',
        triggerAriaLabel: 'Deferred model',
      })
    );

    const trigger = container.querySelector('button[role="combobox"]');
    if (!(trigger instanceof HTMLElement)) throw new Error('Missing deferred trigger');
    expect((trigger as HTMLButtonElement).disabled).toBe(false);
    expect(trigger.textContent).toContain('Select a model');
    expect(container.textContent).not.toContain('No models');

    React.act(() => {
      trigger.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(onLoadModels).toHaveBeenCalled();
    const content = container.querySelector('[data-testid="popover-content"]');
    expect(content?.textContent).toContain('Loading models...');
    expect(container.querySelector('button[role="combobox"]')).toBe(trigger);

    render(
      React.createElement(ModelCombobox, {
        models: MODELS,
        value: undefined,
        onValueChange: jest.fn(),
        isLoading: false,
        onLoadModels,
        variant: 'compact',
        triggerAriaLabel: 'Deferred model',
      })
    );

    expect(container.querySelector('[data-testid="popover-content"]')?.textContent).toContain(
      'Example model'
    );
  });

  it('shows loading text for a deferred picker with a pinned model', () => {
    const pinnedModel: ModelOption = { id: 'example/pinned', name: 'Pinned model' };
    const onLoadModels = jest.fn();
    render(
      React.createElement(ModelCombobox, {
        models: [],
        pinnedModel,
        value: undefined,
        onValueChange: jest.fn(),
        isLoading: true,
        onLoadModels,
        variant: 'compact',
        triggerAriaLabel: 'Deferred pinned model',
      })
    );

    const trigger = container.querySelector('button[role="combobox"]');
    if (!(trigger instanceof HTMLElement)) throw new Error('Missing deferred trigger');

    React.act(() => {
      trigger.dispatchEvent(new Event('click', { bubbles: true }));
    });

    const content = container.querySelector('[data-testid="popover-content"]');
    expect(content?.textContent).toContain('Loading models...');
    expect(content?.textContent).not.toContain('No models match your search');

    const input = content?.querySelector('input');
    if (!input) throw new Error('Missing search input');
    const valueSetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    React.act(() => {
      valueSetter?.call(input, 'zzzz');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(content?.textContent).toContain('Loading models...');
    expect(content?.textContent).not.toContain('No models match your search');
  });

  it('preserves the loading skeleton for eager callers without onLoadModels', () => {
    render(
      React.createElement(ModelCombobox, {
        models: [],
        value: undefined,
        onValueChange: jest.fn(),
        isLoading: true,
        variant: 'compact',
        triggerAriaLabel: 'Eager model',
      })
    );

    expect(container.querySelector('button[role="combobox"]')).toBeNull();
    expect(container.querySelector('[data-skeleton="true"]')).not.toBeNull();
  });

  it('preserves the disabled empty state for eager callers without onLoadModels', () => {
    render(
      React.createElement(ModelCombobox, {
        models: [],
        value: undefined,
        onValueChange: jest.fn(),
        variant: 'compact',
        triggerAriaLabel: 'Eager model',
      })
    );

    const button = container.querySelector('button');
    expect(button?.textContent).toContain('No models');
    expect((button as HTMLButtonElement | null)?.disabled).toBe(true);
  });
});
