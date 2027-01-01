/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked modules and the component are required after the mocks register. */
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
import { createRequire } from 'node:module';
import React, { act, createElement, forwardRef } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type * as ModelComboboxModule from './ModelCombobox';
import type * as ModelComboboxOptionsModule from './model-combobox-options';
import type { ModelOption } from './model-option';

globalThis.React = React;

type MockProps = {
  children?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  [key: string]: unknown;
};

let mockCommandInputProps: { onValueChange?: (value: string) => void } = {};
let mockPreferredModels: ReadonlyArray<string> = [];

jest.mock('@/components/ui/popover', () => {
  const OpenContext = React.createContext<(() => void) | undefined>(undefined);
  return {
    Popover: ({ children, onOpenChange }: MockProps & { onOpenChange?: (open: boolean) => void }) =>
      createElement(OpenContext.Provider, { value: () => onOpenChange?.(true) }, children),
    PopoverTrigger: ({ children }: MockProps) => {
      const open = React.useContext(OpenContext);
      if (!React.isValidElement<{ onClick?: () => void }>(children)) return children;
      return React.cloneElement(children, { onClick: () => open?.() });
    },
    PopoverContent: ({ children }: MockProps) => createElement('div', null, children),
  };
});

jest.mock('@/components/ui/command', () => ({
  Command: ({ children }: MockProps) => createElement('div', null, children),
  CommandInput: (props: { onValueChange?: (value: string) => void }) => {
    mockCommandInputProps = props;
    return createElement('input');
  },
  CommandList: forwardRef<HTMLDivElement, MockProps>(function MockCommandList(
    { children, ...props },
    ref
  ) {
    return createElement(
      'div',
      { ...props, ref, 'data-testid': 'model-list' },
      children as React.ReactNode
    );
  }),
  CommandGroup: ({ children }: MockProps) => createElement('div', null, children),
  CommandItem: ({ children, ...props }: MockProps) => createElement('div', props, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: forwardRef<HTMLButtonElement, MockProps>(function MockButton(
    { children, variant: _variant, size: _size, ...props },
    ref
  ) {
    return createElement('button', { ...props, ref }, children as React.ReactNode);
  }),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: MockProps) => createElement('span', null, children),
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => null,
}));

jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: MockProps) => createElement(React.Fragment, null, children),
  TooltipTrigger: ({ children }: MockProps) => createElement(React.Fragment, null, children),
  TooltipContent: ({ children }: MockProps) => createElement('span', null, children),
}));

jest.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelFavorites: () => ({
    favorites: [],
    favoritesError: null,
    refetchFavorites: () => {},
    addFavorite: () => {},
    removeFavorite: () => {},
  }),
}));

jest.mock('./usePreferredModels', () => ({
  usePreferredModels: () => mockPreferredModels,
}));

jest.mock('@/lib/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
}));

jest.mock('@/lib/format-model-name', () => ({
  formatShortModelDisplayName: (name: string) => name,
}));

jest.mock('@/components/shared/free-model-data-disclosure', () => ({
  BYOK_MODEL_LABEL: 'BYOK',
  FREE_MODEL_DATA_LABEL: 'Free model data',
  FREE_MODEL_FREE_LABEL: 'Free',
  getFreeModelDataTooltip: () => 'Free model data',
  mayTrainOnYourPrompts: () => false,
  modelDataDisclosureBadges: () => ({ free: false, byok: false, collectsData: false }),
}));

jest.mock('./model-combobox-options', () => {
  const actual = jest.requireActual<typeof ModelComboboxOptionsModule>('./model-combobox-options');
  return {
    ...actual,
    computeVirtualWindowRange: jest.fn(actual.computeVirtualWindowRange),
    createModelOptionGroupingIndex: jest.fn(actual.createModelOptionGroupingIndex),
    groupIndexedModelOptions: jest.fn(actual.groupIndexedModelOptions),
    resolveModelListScrollWindow: jest.fn(actual.resolveModelListScrollWindow),
  };
});

const { ModelCombobox } = require('./ModelCombobox') as typeof ModelComboboxModule;
const {
  computeVirtualWindowRange,
  createModelOptionGroupingIndex,
  groupIndexedModelOptions,
  resolveModelListScrollWindow,
} = require('./model-combobox-options') as typeof ModelComboboxOptionsModule;

const mockComputeVirtualWindowRange = jest.mocked(computeVirtualWindowRange);
const mockCreateModelOptionGroupingIndex = jest.mocked(createModelOptionGroupingIndex);
const mockGroupIndexedModelOptions = jest.mocked(groupIndexedModelOptions);
const mockResolveModelListScrollWindow = jest.mocked(resolveModelListScrollWindow);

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
  if (!container) throw new Error('ModelCombobox test root missing');
  return {
    container: container as HTMLElement,
    restore: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

const models: ModelOption[] = Array.from({ length: 300 }, (_, index) => ({
  id: `provider/model-${String(index).padStart(3, '0')}`,
  name: `Model ${String(index).padStart(3, '0')}`,
}));

type PendingFrame = { id: number; callback: FrameRequestCallback; cancelled: boolean };

describe('ModelCombobox scroll coalescing', () => {
  let container: HTMLElement;
  let restoreDom: () => void;
  let createRoot: typeof createReactRoot;
  let root: Root | undefined;
  let frames: PendingFrame[] = [];
  let nextFrameId = 1;
  let mockRequestAnimationFrame: jest.Mock<(callback: FrameRequestCallback) => number>;
  let mockCancelAnimationFrame: jest.Mock<(id: number) => void>;

  beforeAll(async () => {
    const dom = installDom();
    container = dom.container;
    restoreDom = dom.restore;
    ({ createRoot } = await import('react-dom/client'));
  });

  afterAll(() => {
    restoreDom();
  });

  beforeEach(() => {
    container.replaceChildren();
    frames = [];
    nextFrameId = 1;
    mockComputeVirtualWindowRange.mockClear();
    mockCreateModelOptionGroupingIndex.mockClear();
    mockGroupIndexedModelOptions.mockClear();
    mockResolveModelListScrollWindow.mockClear();
    mockPreferredModels = [];
    mockRequestAnimationFrame = jest.fn((callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.push({ id, callback, cancelled: false });
      return id;
    });
    mockCancelAnimationFrame = jest.fn((id: number) => {
      const frame = frames.find(candidate => candidate.id === id);
      if (frame) frame.cancelled = true;
    });
    const globals = globalThis as typeof globalThis & Record<string, unknown>;
    globals.requestAnimationFrame = mockRequestAnimationFrame;
    globals.cancelAnimationFrame = mockCancelAnimationFrame;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  });

  async function mount(pinnedModel?: ModelOption) {
    const currentRoot = createRoot(container);
    root = currentRoot;
    await act(async () => {
      currentRoot.render(
        createElement(ModelCombobox, {
          models,
          pinnedModel,
          value: undefined,
          onValueChange: () => {},
        })
      );
    });
    await openPopover();
    return getList();
  }

  async function openPopover() {
    const trigger = container.querySelector<HTMLButtonElement>('button[role="combobox"]');
    if (!trigger) throw new Error('ModelCombobox trigger missing');
    await act(async () => {
      trigger.click();
    });
  }

  function getList() {
    const list = container.querySelector<HTMLDivElement>('[data-testid="model-list"]');
    if (!list) throw new Error('Model list not rendered');
    list.scrollTo = jest.fn();
    return list;
  }

  function dispatchScroll(list: HTMLDivElement, scrollTop: number) {
    list.scrollTop = scrollTop;
    list.dispatchEvent(new Event('scroll'));
  }

  function flushFrames() {
    const pending = frames;
    frames = [];
    act(() => {
      for (const frame of pending) {
        if (!frame.cancelled) frame.callback(16);
      }
    });
  }

  it('does not allocate the model list while the popover is closed', async () => {
    mockComputeVirtualWindowRange.mockClear();
    const currentRoot = createRoot(container);
    root = currentRoot;
    await act(async () => {
      currentRoot.render(
        createElement(ModelCombobox, {
          models,
          value: undefined,
          onValueChange: () => {},
        })
      );
    });

    expect(container.querySelector('[data-testid="model-list"]')).toBeNull();
    expect(mockComputeVirtualWindowRange).not.toHaveBeenCalled();

    await openPopover();

    expect(container.querySelector('[data-testid="model-list"]')).not.toBeNull();
    expect(mockComputeVirtualWindowRange).toHaveBeenCalled();
  });

  it('coalesces scroll events per frame and skips renders within the rendered range', async () => {
    const list = await mount();
    act(() => dispatchScroll(list, 10));
    flushFrames();
    expect(mockComputeVirtualWindowRange.mock.calls.length).toBe(2);

    const rendersBefore = mockComputeVirtualWindowRange.mock.calls.length;
    const resolvesBefore = mockResolveModelListScrollWindow.mock.calls.length;
    const framesRequestedBefore = mockRequestAnimationFrame.mock.calls.length;

    act(() => {
      for (const scrollTop of [12, 20, 30, 40, 50]) {
        dispatchScroll(list, scrollTop);
      }
    });

    expect(mockRequestAnimationFrame).toHaveBeenCalledTimes(framesRequestedBefore + 1);
    expect(frames).toHaveLength(1);
    expect(mockComputeVirtualWindowRange).toHaveBeenCalledTimes(rendersBefore);

    flushFrames();

    expect(mockResolveModelListScrollWindow).toHaveBeenCalledTimes(resolvesBefore + 1);
    expect(mockComputeVirtualWindowRange).toHaveBeenCalledTimes(rendersBefore);
  });

  it('commits the latest scroll offset when the virtual range changes', async () => {
    const list = await mount();
    act(() => dispatchScroll(list, 10));
    flushFrames();
    const rendersBefore = mockComputeVirtualWindowRange.mock.calls.length;

    act(() => {
      dispatchScroll(list, 100);
      dispatchScroll(list, 5000);
    });
    flushFrames();

    expect(mockComputeVirtualWindowRange).toHaveBeenCalledTimes(rendersBefore + 1);
    expect(mockResolveModelListScrollWindow).toHaveBeenLastCalledWith(
      expect.any(Array),
      5000,
      256,
      0,
      { start: 0, end: 11 }
    );
    expect(container.textContent).toContain('Model 083');
    expect(container.textContent).toContain('Model 098');
    expect(container.textContent).not.toContain('Model 000');
  });

  it('does not advance the rendered range before a coalesced scroll commits', async () => {
    const list = await mount();
    act(() => dispatchScroll(list, 5000));

    // A parent re-render before the coalesced frame must not render the far
    // range ahead of the committed scroll offset.
    act(() => {
      root?.render(
        createElement(ModelCombobox, {
          models,
          value: undefined,
          helperText: 'Updated',
          onValueChange: () => {},
        })
      );
    });
    expect(mockComputeVirtualWindowRange).toHaveBeenLastCalledWith(expect.any(Array), 0, 256);
    expect(container.textContent).toContain('Model 000');
    expect(container.textContent).not.toContain('Model 083');

    flushFrames();
    expect(mockComputeVirtualWindowRange).toHaveBeenLastCalledWith(expect.any(Array), 5000, 256);
    expect(container.textContent).toContain('Model 083');

    act(() => dispatchScroll(list, 0));
    flushFrames();
    expect(mockComputeVirtualWindowRange).toHaveBeenLastCalledWith(expect.any(Array), 0, 256);
    expect(container.textContent).toContain('Model 000');
    expect(container.textContent).not.toContain('Model 083');
  });

  it('accounts for the pinned model offset when deciding whether to render', async () => {
    const pinnedModel: ModelOption = { id: 'pinned/model', name: 'Pinned Model' };
    const list = await mount(pinnedModel);
    const rendersBefore = mockComputeVirtualWindowRange.mock.calls.length;

    act(() => dispatchScroll(list, 44));
    flushFrames();

    expect(mockResolveModelListScrollWindow).toHaveBeenLastCalledWith(
      expect.any(Array),
      44,
      256,
      44,
      expect.any(Object)
    );
    expect(mockComputeVirtualWindowRange).toHaveBeenCalledTimes(rendersBefore);
  });

  it('cancels a pending frame and removes the listener on unmount', async () => {
    const list = await mount();
    act(() => dispatchScroll(list, 5000));
    expect(frames).toHaveLength(1);
    const frameId = frames[0].id;
    const rendersBefore = mockComputeVirtualWindowRange.mock.calls.length;

    act(() => root?.unmount());
    root = undefined;

    expect(mockCancelAnimationFrame).toHaveBeenCalledWith(frameId);
    flushFrames();
    expect(mockComputeVirtualWindowRange).toHaveBeenCalledTimes(rendersBefore);

    act(() => dispatchScroll(list, 7000));
    expect(mockRequestAnimationFrame).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending frame and resets scroll on search changes', async () => {
    const list = await mount();
    act(() => dispatchScroll(list, 5000));
    flushFrames();
    expect(mockComputeVirtualWindowRange).toHaveBeenLastCalledWith(expect.any(Array), 5000, 256);

    act(() => dispatchScroll(list, 7000));
    expect(frames).toHaveLength(1);
    const frameId = frames[0].id;

    act(() => mockCommandInputProps.onValueChange?.('Model'));

    expect(mockCancelAnimationFrame).toHaveBeenCalledWith(frameId);
    expect(list.scrollTo).toHaveBeenCalledWith({ top: 0 });
    expect(mockComputeVirtualWindowRange).toHaveBeenLastCalledWith(expect.any(Array), 0, 256);
    flushFrames();
    expect(container.textContent).toContain('Model 000');
    expect(container.textContent).not.toContain('Model 083');

    const framesRequestedBefore = mockRequestAnimationFrame.mock.calls.length;
    act(() => dispatchScroll(list, 1000));
    expect(mockRequestAnimationFrame).toHaveBeenCalledTimes(framesRequestedBefore + 1);
    flushFrames();
    expect(mockComputeVirtualWindowRange).toHaveBeenLastCalledWith(expect.any(Array), 1000, 256);
  });

  it('reuses the precomputed grouping index across search changes only', async () => {
    await mount();
    const groupingCallsAfterMount = mockGroupIndexedModelOptions.mock.calls.length;
    const groupingIndexCallsAfterMount = mockCreateModelOptionGroupingIndex.mock.calls.length;
    expect(groupingIndexCallsAfterMount).toBe(1);
    expect(groupingCallsAfterMount).toBe(1);

    act(() => mockCommandInputProps.onValueChange?.('Model 0'));
    expect(mockCreateModelOptionGroupingIndex).toHaveBeenCalledTimes(1);
    expect(mockGroupIndexedModelOptions.mock.calls.length).toBeGreaterThan(groupingCallsAfterMount);

    const groupingCallsBeforeFavorites = mockGroupIndexedModelOptions.mock.calls.length;
    await act(async () => {
      root?.render(
        createElement(ModelCombobox, {
          models,
          favorites: true,
          value: undefined,
          onValueChange: () => {},
        })
      );
    });
    expect(mockCreateModelOptionGroupingIndex).toHaveBeenCalledTimes(1);
    expect(mockGroupIndexedModelOptions.mock.calls.length).toBeGreaterThan(
      groupingCallsBeforeFavorites
    );

    const nextModels = models.map(model => ({ ...model }));
    await act(async () => {
      root?.render(
        createElement(ModelCombobox, {
          models: nextModels,
          favorites: true,
          value: undefined,
          onValueChange: () => {},
        })
      );
    });
    expect(mockCreateModelOptionGroupingIndex).toHaveBeenCalledTimes(2);

    mockPreferredModels = ['provider/model-001'];
    await act(async () => {
      root?.render(
        createElement(ModelCombobox, {
          models: nextModels,
          favorites: true,
          value: undefined,
          onValueChange: () => {},
        })
      );
    });
    expect(mockCreateModelOptionGroupingIndex).toHaveBeenCalledTimes(3);
  });
});
