import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentType } from 'react';
import type { EditorProps, OnChange } from '@monaco-editor/react';

const mockMutate = jest.fn();
const mockRefetch = jest.fn();
let mockQueryData: unknown;
let mockQueryError: Error | null = null;
let mockCapturedMutation: unknown;
const mockSetQueryData = jest.fn((_queryKey: unknown, updater: unknown) => {
  mockQueryData =
    typeof updater === 'function'
      ? (updater as (current: unknown) => unknown)(mockQueryData)
      : updater;
});

jest.mock('@/components/monaco/monaco-react', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Editor: ({ value, onChange, height, defaultLanguage, options }: EditorProps) =>
      ReactActual.createElement('textarea', {
        value,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) =>
          onChange?.(event.currentTarget.value, {} as Parameters<OnChange>[1]),
        'aria-label': options?.ariaLabel,
        'data-height': height,
        'data-language': defaultLanguage,
      }),
  };
});

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockQueryData,
    isLoading: false,
    error: mockQueryError,
    refetch: mockRefetch,
  }),
  useQueryClient: () => ({ setQueryData: mockSetQueryData, invalidateQueries: jest.fn() }),
  useMutation: (options: unknown) => {
    mockCapturedMutation = options;
    return { isPending: false, mutate: mockMutate };
  },
}));

jest.mock('@/lib/trpc/utils', () => {
  const config = {
    get: { queryOptions: () => ({}), queryKey: () => [] },
    set: { mutationOptions: (options: unknown) => options },
  };
  return {
    useTRPC: () => ({
      admin: {
        autoFreeConfig: config,
        byokOnlyProviders: config,
        customPricing: config,
        preferredProviderOrder: config,
      },
    }),
  };
});

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

type EditorCase = {
  name: string;
  load: () => Promise<{ default: ComponentType }>;
  queryData: unknown;
  label: string;
  height: string;
  validConfig: unknown;
};

const CASES: EditorCase[] = [
  {
    name: 'AutoFreeContent',
    load: () => import('./AutoFreeContent').then(module => ({ default: module.AutoFreeContent })),
    queryData: { config: null, fallback: { models: [] } },
    label: 'Auto Free configuration JSON',
    height: '420px',
    validConfig: {
      models: [{ model: 'openai/gpt-4o-mini', weight: 1, reasoning: {} }],
    },
  },
  {
    name: 'ByokOnlyProvidersContent',
    load: () =>
      import('./ByokOnlyProvidersContent').then(module => ({
        default: module.ByokOnlyProvidersContent,
      })),
    queryData: { config: null },
    label: 'BYOK-only providers configuration JSON',
    height: '560px',
    validConfig: {
      rules: [
        {
          includes: ['claude'],
          providers: ['anthropic'],
          includePaidEnterprise: false,
        },
      ],
    },
  },
  {
    name: 'CustomPricingContent',
    load: () =>
      import('./CustomPricingContent').then(module => ({ default: module.CustomPricingContent })),
    queryData: { config: null },
    label: 'Custom pricing configuration JSON',
    height: '320px',
    validConfig: { free_models: ['acme/free-model'], expensive_models: [] },
  },
  {
    name: 'PreferredProviderOrderContent',
    load: () =>
      import('./PreferredProviderOrderContent').then(module => ({
        default: module.PreferredProviderOrderContent,
      })),
    queryData: { config: null },
    label: 'Preferred provider order configuration JSON',
    height: '560px',
    validConfig: {
      rules: [{ includes: ['claude'], providers: ['anthropic'] }],
    },
  },
];

async function withComponent(
  load: EditorCase['load'],
  run: (container: HTMLElement, rerender: () => Promise<void>) => Promise<void>
) {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  document.oninput = null;
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    const { createRoot } = await import('react-dom/client');
    const Component = (await load()).default;
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Component));
      });
      await run(container, async () => {
        await act(async () => {
          root.render(createElement(Component));
        });
      });
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function setTextarea(field: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  if (!setter) throw new Error('Textarea value setter missing');
  setter.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    candidate => candidate.textContent === text
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button;
}

beforeEach(() => {
  mockMutate.mockReset();
  mockRefetch.mockReset();
  mockCapturedMutation = undefined;
  mockQueryError = null;
});

describe.each(CASES)('$name', editorCase => {
  beforeEach(() => {
    mockQueryData = editorCase.queryData;
  });

  it('renders a labelled Monaco JSON editor', async () => {
    await withComponent(editorCase.load, async container => {
      const field = container.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${editorCase.label}"]`
      );
      if (!field) throw new Error(`Missing editor: ${editorCase.label}`);

      expect(field.getAttribute('data-language')).toBe('json');
      expect(field.getAttribute('data-height')).toBe(editorCase.height);
    });
  });

  it('rejects invalid JSON syntax, clears the error on edit, and saves valid JSON', async () => {
    await withComponent(editorCase.load, async container => {
      const field = container.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${editorCase.label}"]`
      );
      if (!field) throw new Error(`Missing editor: ${editorCase.label}`);

      await act(async () => {
        setTextarea(field, '{');
      });
      await act(async () => {
        buttonByText(container, 'Save').click();
        for (let index = 0; index < 4; index++) await Promise.resolve();
      });

      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Invalid JSON syntax'
      );
      expect(mockMutate).not.toHaveBeenCalled();

      await act(async () => {
        setTextarea(field, JSON.stringify(editorCase.validConfig, null, 2));
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();

      await act(async () => {
        buttonByText(container, 'Save').click();
        for (let index = 0; index < 4; index++) await Promise.resolve();
      });

      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(mockMutate).toHaveBeenCalledWith({ config: editorCase.validConfig });
      expect(mockCapturedMutation).toBeDefined();
    });
  });

  it('keeps active edits when background query refetches replace server data', async () => {
    await withComponent(editorCase.load, async (container, rerender) => {
      const field = container.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${editorCase.label}"]`
      );
      if (!field) throw new Error(`Missing editor: ${editorCase.label}`);

      const edited = JSON.stringify(editorCase.validConfig);
      await act(async () => {
        setTextarea(field, edited);
      });

      mockQueryData = { config: { ...(editorCase.validConfig as object) }, fallback: {} };
      await rerender();

      expect(field.value).toBe(edited);
    });
  });

  it('writes the saved config into the query cache before clearing the draft', async () => {
    await withComponent(editorCase.load, async (container, rerender) => {
      const field = container.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${editorCase.label}"]`
      );
      if (!field) throw new Error(`Missing editor: ${editorCase.label}`);

      await act(async () => {
        setTextarea(field, JSON.stringify(editorCase.validConfig));
      });
      expect(buttonByText(container, 'Save').disabled).toBe(false);

      await act(async () => {
        (
          mockCapturedMutation as { onSuccess?: (result: { config: unknown }) => void } | undefined
        )?.onSuccess?.({ config: editorCase.validConfig });
      });
      await rerender();

      const updatedField = container.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${editorCase.label}"]`
      );
      expect(updatedField?.value).toBe(JSON.stringify(editorCase.validConfig, null, 2));
      expect(buttonByText(container, 'Save').disabled).toBe(true);
      expect(mockQueryData).toMatchObject({ config: editorCase.validConfig });
      if (typeof editorCase.queryData === 'object' && editorCase.queryData !== null) {
        if ('fallback' in editorCase.queryData) {
          expect(mockQueryData).toMatchObject({ fallback: editorCase.queryData.fallback });
        }
      }
    });
  });

  it('blocks saving when config failed to load and retries on request', async () => {
    mockQueryData = undefined;
    mockQueryError = new Error('load failed');
    await withComponent(editorCase.load, async container => {
      expect(container.querySelector('textarea')).toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not load');
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('load failed');

      await act(async () => {
        buttonByText(container, 'Try again').click();
      });
      expect(mockRefetch).toHaveBeenCalledTimes(1);
    });
  });
});
