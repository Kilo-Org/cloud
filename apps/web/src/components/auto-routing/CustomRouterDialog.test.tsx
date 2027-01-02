import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { CustomRouterSummary } from '@kilocode/auto-routing-contracts';
import type * as AutoRoutingContracts from '@kilocode/auto-routing-contracts';

const mockModelsFixture = {
  data: [
    {
      id: 'vendor/a',
      name: 'Model A',
      isCustomLlm: false,
      isFree: false,
      mayTrainOnYourPrompts: false,
      hasUserByokAvailable: false,
    },
    {
      id: 'vendor/b',
      name: 'Model B',
      isCustomLlm: false,
      isFree: true,
      mayTrainOnYourPrompts: false,
      hasUserByokAvailable: false,
    },
  ],
};
const mockMeasurementsFixture = {
  baseRouter: 'efficient',
  models: [{ model: 'vendor/a', variants: [null] }],
};
const mockComboboxModels: { add?: unknown[]; measurement?: unknown[] } = {};
const mockNameInput: {
  onChange?: (event: { target: { value: string } }) => void;
  maxLength?: number;
} = {};

jest.mock('@kilocode/auto-routing-contracts', () => {
  const actual = jest.requireActual<typeof AutoRoutingContracts>(
    '@kilocode/auto-routing-contracts'
  );
  return {
    ...actual,
    DEFAULT_AUTO_ROUTER: 'frontier',
    DEFAULT_AUTO_ROUTING_MODE: 'cheapest',
    MAX_CUSTOM_ROUTER_NAME_LENGTH: 42,
  };
});

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockMeasurementsFixture,
    isLoading: false,
    isError: false,
    refetch: () => undefined,
  }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null }),
  useQueryClient: () => ({ fetchQuery: async () => ({ blocked: [] }) }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    customRouterBenchmarks: { blockedModels: { queryOptions: () => ({}) } },
  }),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({ data: mockModelsFixture, isLoading: false, error: null }),
}));

jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: { label?: string; models: unknown[] }) => {
    if (props.label === 'Add model') mockComboboxModels.add = props.models;
    else if (props.label?.startsWith('Platform measurement for')) {
      mockComboboxModels.measurement = props.models;
    }
    return createElement('div', { 'data-combobox': props.label });
  },
}));

let mockClosePrevented = false;
const mockCloseEvent = {
  preventDefault: () => {
    mockClosePrevented = true;
  },
};

jest.mock('@/components/ui/dialog', () => {
  const container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  function DialogContent({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children?: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) {
    const callbacks = React.useRef({ onOpenAutoFocus, onCloseAutoFocus });
    callbacks.current = { onOpenAutoFocus, onCloseAutoFocus };
    React.useEffect(() => {
      callbacks.current.onOpenAutoFocus?.();
      return () => {
        callbacks.current.onCloseAutoFocus?.(mockCloseEvent);
      };
    }, []);
    return createElement('div', null, children);
  }
  return {
    Dialog: container,
    DialogContent,
    DialogDescription: container,
    DialogFooter: container,
    DialogHeader: container,
    DialogTitle: container,
  };
});

jest.mock('@/components/ui/select', () => {
  const container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Select: ({ children, value }: { children?: React.ReactNode; value?: string }) =>
      createElement('div', { 'data-select-value': value }, children),
    SelectTrigger: container,
    SelectContent: container,
    SelectItem: container,
    SelectValue: () => null,
  };
});

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.ComponentProps<'label'>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: {
    id?: string;
    value?: string;
    maxLength?: number;
    'aria-describedby'?: string;
    'aria-invalid'?: boolean;
    onChange?: (event: { target: { value: string } }) => void;
  }) => {
    if (typeof props.id === 'string' && props.id.endsWith('-name')) {
      mockNameInput.onChange = props.onChange;
      mockNameInput.maxLength = props.maxLength;
    }
    return createElement('input', {
      id: props.id,
      value: props.value ?? '',
      maxLength: props.maxLength,
      'aria-describedby': props['aria-describedby'],
      'aria-invalid': props['aria-invalid'],
      readOnly: true,
    });
  },
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'ResizeObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const focused: Element[] = [];
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => focused.at(-1) ?? document.body,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      focused.push(this);
    },
  });
  return {
    container,
    focused,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

const router: CustomRouterSummary = {
  id: 'router-1',
  scope: 'user',
  slug: 'my-router',
  name: 'My Router',
  modelId: 'kilo-auto/custom/user/my-router',
  baseRouter: 'efficient',
  mode: 'cost_per_accuracy',
  defaultEntryKey: 'gateway:vendor/a',
  canEdit: true,
  entries: [
    {
      key: 'gateway:vendor/a',
      entry: { kind: 'gateway', model: 'vendor/a', measuredAs: 'vendor/a' },
      needsClientEval: false,
      variants: [],
    },
  ],
};

describe('CustomRouterDialog option memoization', () => {
  beforeEach(() => {
    mockClosePrevented = false;
  });

  it('keeps model options stable while editing unrelated draft fields', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, dialog] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRouterDialog'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(
          createElement(dialog.CustomRouterDialog, {
            scope: 'user',
            organizationId: undefined,
            router,
            onClose: () => undefined,
            onSaved: () => undefined,
          })
        );
        await Promise.resolve();
      });

      const initialAddModels = mockComboboxModels.add;
      const initialMeasurementModels = mockComboboxModels.measurement;
      expect(initialAddModels).toEqual([expect.objectContaining({ id: 'vendor/b' })]);
      expect(initialMeasurementModels).toEqual([{ id: 'vendor/a', name: 'vendor/a' }]);

      const onChange = mockNameInput.onChange;
      if (!onChange) throw new Error('name input missing');
      await act(async () => {
        onChange({ target: { value: 'Renamed Router' } });
        await Promise.resolve();
      });

      expect(mockComboboxModels.add).toBe(initialAddModels);
      expect(mockComboboxModels.measurement).toBe(initialMeasurementModels);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('uses the shared auto-routing contract defaults and name limit for new routers', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, dialog] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRouterDialog'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(
          createElement(dialog.CustomRouterDialog, {
            scope: 'user',
            organizationId: undefined,
            router: undefined,
            onClose: () => undefined,
            onSaved: () => undefined,
          })
        );
        await Promise.resolve();
      });

      const selectValues = Array.from(dom.container.querySelectorAll('[data-select-value]')).map(
        element => element.getAttribute('data-select-value')
      );
      expect(selectValues).toEqual(['frontier', 'cheapest']);
      expect(mockNameInput.maxLength).toBe(42);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('returns focus to the opener when unmounted, but not when detached or disabled', async () => {
    for (const mode of ['connected', 'detached', 'disabled'] as const) {
      mockClosePrevented = false;
      const dom = installDom();
      let root: Root | undefined;
      try {
        const [{ createRoot }, dialog] = await Promise.all([
          import('react-dom/client'),
          import('./CustomRouterDialog'),
        ]);
        const opener = document.createElement('button');
        document.body.append(opener);
        opener.focus();

        root = createRoot(dom.container);
        await act(async () => {
          root?.render(
            createElement(dialog.CustomRouterDialog, {
              scope: 'user',
              organizationId: undefined,
              router: undefined,
              onClose: () => undefined,
              onSaved: () => undefined,
            })
          );
          await Promise.resolve();
        });

        if (mode === 'detached') opener.remove();
        if (mode === 'disabled') (opener as HTMLButtonElement).disabled = true;
        const expectedFocusCount = dom.focused.length;
        act(() => root?.unmount());
        root = undefined;

        if (mode === 'connected') {
          expect(mockClosePrevented).toBe(true);
          expect(dom.focused).toHaveLength(expectedFocusCount + 1);
          expect(dom.focused.at(-1)).toBe(opener);
          expect(document.activeElement).toBe(opener);
        } else {
          expect(mockClosePrevented).toBe(false);
          expect(dom.focused).toHaveLength(expectedFocusCount);
        }
      } finally {
        if (root) act(() => root?.unmount());
        dom.cleanup();
      }
    }
  });

  it('announces validation errors and links them to the name and slug inputs', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      const [{ createRoot }, dialog] = await Promise.all([
        import('react-dom/client'),
        import('./CustomRouterDialog'),
      ]);

      root = createRoot(dom.container);
      await act(async () => {
        root?.render(
          createElement(dialog.CustomRouterDialog, {
            scope: 'user',
            organizationId: undefined,
            router: undefined,
            onClose: () => undefined,
            onSaved: () => undefined,
          })
        );
        await Promise.resolve();
      });

      const nameInput = dom.container.querySelector('input[id$="-name"]');
      const slugInput = dom.container.querySelector('input[id$="-slug"]');
      if (!nameInput || !slugInput) throw new Error('name or slug input missing');
      const slugHelp = dom.container.querySelector('[id$="-slug-help"]');
      if (!slugHelp) throw new Error('slug help missing');
      const slugHelpId = slugHelp.getAttribute('id');

      expect(dom.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
      expect(nameInput.getAttribute('aria-describedby')).toBeNull();
      expect(slugInput.getAttribute('aria-describedby')).toBe(slugHelpId);

      const form = dom.container.querySelector('form');
      if (!form) throw new Error('form missing');
      await act(async () => {
        form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });

      const alerts = Array.from(dom.container.querySelectorAll('[role="alert"]'));
      expect(alerts.map(element => element.textContent?.trim())).toEqual([
        'Enter a name.',
        'Use 1–40 lowercase letters, digits, or hyphens. Start and end with a letter or digit.',
        'Add at least one model.',
      ]);

      const nameError = dom.container.querySelector('[id$="-name-error"]');
      const slugError = dom.container.querySelector('[id$="-slug-error"]');
      const entriesError = dom.container.querySelector('[id$="-entries-error"]');
      if (!nameError || !slugError || !entriesError) throw new Error('validation errors missing');

      expect(nameInput.getAttribute('aria-invalid')).toBe('true');
      expect(slugInput.getAttribute('aria-invalid')).toBe('true');
      expect(nameInput.getAttribute('aria-describedby')).toBe(nameError.getAttribute('id'));
      expect(slugInput.getAttribute('aria-describedby')).toBe(
        `${slugHelpId} ${slugError.getAttribute('id')}`
      );
      expect(entriesError.getAttribute('role')).toBe('alert');
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
